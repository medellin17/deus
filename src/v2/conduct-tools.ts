import fs from "node:fs";
import path from "node:path";

import type {
  ClientMcpTool,
  ClientMcpToolContext,
  ClientMcpToolResult,
} from "@opencode/client/mcp";

import type { AgentRef } from "./agents.ts";
import { MODEL_REF } from "./model.ts";
import { preflightCostCap } from "./pricing.ts";
import type { AgentWorkspace } from "./registry.ts";
import { resolveSessionDirectory } from "./workspace.ts";

/**
 * The conductor tool surface: the only boundary between the LLM and the runner
 * state. The MCP server exposes these tools to every session in the directory
 * (spike 2026-12-20), so each handler authorizes the calling session first, and
 * the client validates no arguments, so handlers own validation too.
 *
 * This module must not import the conductor loop module: every callback into
 * the runner goes through ConductDeps, which the loop implements.
 */

export type ConductToolName =
  | "spawn"
  | "send"
  | "wait"
  | "observe"
  | "result"
  | "cancel"
  | "needs_person"
  | "plan_update";

/** Exactly the tools of SPEC §7, in its order: no `accept`, no `steer`. */
export const CONDUCT_TOOL_NAMES: readonly ConductToolName[] = [
  "spawn",
  "send",
  "wait",
  "observe",
  "result",
  "cancel",
  "needs_person",
  "plan_update",
];

/** MCP server name; tools reach the model as `deus-conductor_<tool>`. */
export const CONDUCT_MCP_NAME = "deus-conductor";

/** Tool-boundary limits of PLAN Architecture «Бюджет и проверки». */
export const CONDUCT_PLAN_MAX_BYTES = 512 * 1024;
export const CONDUCT_OBSERVE_MAX_CHARS = 20_000;
export const CONDUCT_CHILD_SUMMARY_MAX_CHARS = 4_000;

/** The one child lifecycle enum; the conductor loop owns the transitions, this is the vocabulary. */
export type ConductChildStatus =
  | "starting"
  | "running"
  | "idle"
  | "gating"
  | "done"
  | "failed"
  | "cancelled"
  | "lost";

/**
 * The transition table of `ConductChild.status` (Architecture: one enum, no
 * interacting flags). A row lists every legal target of that status; the loop
 * and the tool guards read this table, so an unlisted move is a refusal, not a
 * silent rewrite.
 *
 * `done` and `cancelled` are final. `failed` and `lost` end the current turn
 * but not the child: `send` revives `failed` once as a rework (the second
 * attempt), and `cancel` closes either of them and frees the slot for a new
 * spawn. A `lost` session cannot be revived: only `cancel` applies.
 */
export const CONDUCT_CHILD_TRANSITIONS: Readonly<
  Record<ConductChildStatus, readonly ConductChildStatus[]>
> = {
  starting: ["running", "idle", "failed", "lost", "cancelled"],
  running: ["idle", "gating", "failed", "lost", "cancelled"],
  idle: ["running", "gating", "failed", "lost", "cancelled"],
  gating: ["done", "idle", "failed", "lost", "cancelled"],
  done: [],
  failed: ["running", "cancelled"],
  cancelled: [],
  lost: ["cancelled"],
};

/** True when the table allows the move; guards ask this before a mutation. */
export function canTransitionChild(from: ConductChildStatus, to: ConductChildStatus): boolean {
  return CONDUCT_CHILD_TRANSITIONS[from].includes(to);
}

/** Two attempts per child: its first turn and at most one `send` rework. */
export const CHILD_MAX_ATTEMPTS = 2;

/** Attempts used by a child; a checkpoint from before the counter counts its first attempt. */
export function childAttempts(child: { attempts?: number }): number {
  return child.attempts ?? 1;
}

/**
 * Terminal for a turn: the child receives no automatic mutation. `failed` and
 * `lost` stay terminal for slots and waits, while an explicit `send` (failed
 * only) or `cancel` may still close them.
 */
export function isTerminalChildStatus(status: ConductChildStatus): boolean {
  return status === "done" || status === "failed" || status === "cancelled" || status === "lost";
}

/** What argument and limit validation may read from a child. */
export interface ConductChildView {
  id: string;
  agent: string;
  model?: string;
  mode: "change" | "read";
  status: ConductChildStatus;
  /** Attempts used: the spawn counts as 1, the one `send` rework as 2. */
  attempts?: number;
}

export interface ConductToolDefinition {
  readonly name: ConductToolName;
  readonly description: string;
  /** Mutating calls are serialized by the conductor mutex. */
  readonly mutating: boolean;
  readonly inputSchema: Record<string, unknown>;
}

export const CONDUCT_TOOL_DEFINITIONS: readonly ConductToolDefinition[] = [
  {
    name: "spawn",
    mutating: true,
    description:
      "Создать ребёнка: карточку на доске и живую дочернюю сессию, затем запустить его первый ход. " +
      "mode=change пишет в дерево и работает один в дереве; mode=read только читает.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "Короткое имя ребёнка для доски.",
        },
        goal: {
          type: "string",
          minLength: 1,
          maxLength: 8000,
          description: "Что ребёнок должен сделать: полный dispatch-контракт.",
        },
        done_when: {
          type: "string",
          maxLength: 2000,
          description: "Критерий готовности.",
        },
        agent: {
          type: "string",
          minLength: 1,
          description: "Агент из живого списка проекта.",
        },
        model: {
          type: "string",
          description: "Модель provider/model#variant; по умолчанию модель агента.",
        },
        mode: {
          type: "string",
          enum: ["read", "change"],
          default: "read",
          description: "change пишет в дерево; read всегда только читает.",
        },
      },
      required: ["title", "goal", "agent"],
    },
  },
  {
    name: "send",
    mutating: true,
    description:
      "Отправить текст в очередь живой сессии ребёнка и перевести его ход в running. " +
      "failed-ребёнок оживает так один раз (rework, вторая попытка); после неё send отклоняется. " +
      "Для change-ребёнка нужен свободный слот: другой не-терминальный change-ребёнок блокирует send.",
    inputSchema: {
      type: "object",
      properties: {
        child: {
          type: "string",
          minLength: 1,
          description: "id ребёнка, например child-1.",
        },
        text: {
          type: "string",
          minLength: 1,
          maxLength: 8000,
          description: "Сообщение ребёнку.",
        },
      },
      required: ["child", "text"],
    },
  },
  {
    name: "wait",
    mutating: false,
    description:
      "Дождаться завершения текущего хода ребёнка, отвечая на его permission по политике. " +
      "Таймаут не ошибка: вернётся still running со статусом.",
    inputSchema: {
      type: "object",
      properties: {
        child: {
          type: "string",
          minLength: 1,
          description: "id ребёнка.",
        },
        timeout_ms: {
          type: "integer",
          minimum: 1000,
          maximum: 600000,
          default: 120000,
          description: "Сколько ждать; ограничивается остатком бюджета хода.",
        },
      },
      required: ["child"],
    },
  },
  {
    name: "observe",
    mutating: false,
    description:
      "Вернуть срез прогона без изменения мира: фаза, автономность, waiting, дети, бюджет, " +
      "текст PLAN.md (обрезан) и путь SPEC.md. С child — только этот ребёнок.",
    inputSchema: {
      type: "object",
      properties: {
        child: {
          type: "string",
          minLength: 1,
          description: "Ограничить срез одним ребёнком.",
        },
      },
    },
  },
  {
    name: "result",
    mutating: true,
    description:
      "Проверить работу ребёнка gate'ом и вернуть evidence. Приёмка (accept) делается раннером, " +
      "не моделью; при failed ребёнок остаётся в idle с evidence на доске.",
    inputSchema: {
      type: "object",
      properties: {
        child: {
          type: "string",
          minLength: 1,
          description: "id завершившего ход ребёнка.",
        },
      },
      required: ["child"],
    },
  },
  {
    name: "cancel",
    mutating: true,
    description:
      "Прервать ребёнка и отменить его карточку с указанной причиной. " +
      "failed/lost-ребёнок тоже отменяется: это закрывает его и освобождает слот для нового spawn.",
    inputSchema: {
      type: "object",
      properties: {
        child: {
          type: "string",
          minLength: 1,
          description: "id ребёнка.",
        },
        reason: {
          type: "string",
          minLength: 1,
          maxLength: 500,
          description: "Почему ребёнок отменяется; попадает на доску.",
        },
      },
      required: ["child", "reason"],
    },
  },
  {
    name: "needs_person",
    mutating: true,
    description:
      "Объявить настоящую развилку для человека. Политика автономности решает, остановить " +
      "прогон (wait) или предложить решить самому (continue); класс 1 всегда ждёт человека.",
    inputSchema: {
      type: "object",
      properties: {
        question: {
          type: "string",
          minLength: 1,
          maxLength: 2000,
          description: "Вопрос человеку.",
        },
        class: {
          type: "integer",
          enum: [1, 2, 3],
          description: "1 контракт/необратимое/бюджет/scope, 2 маршрут, 3 рутина.",
        },
        options: {
          type: "array",
          items: { type: "string", maxLength: 200 },
          maxItems: 5,
          description: "Варианты ответа, если они есть.",
        },
      },
      required: ["question", "class"],
    },
  },
  {
    name: "plan_update",
    mutating: true,
    description:
      "Обновить PLAN.md внутри worktree (append или replace). SPEC.md недоступен для записи: " +
      "его меняет только человек.",
    inputSchema: {
      type: "object",
      properties: {
        markdown: {
          type: "string",
          minLength: 1,
          maxLength: 100000,
          description: "Текст обновления.",
        },
        mode: {
          type: "string",
          enum: ["append", "replace"],
          default: "append",
          description: "append дописывает, replace заменяет файл.",
        },
        reason: {
          type: "string",
          minLength: 1,
          maxLength: 500,
          description: "Зачем меняется план; попадает в журнал.",
        },
      },
      required: ["markdown", "reason"],
    },
  },
];

// ---------------------------------------------------------------------------
// Manual argument validation. The MCP client validates nothing (mcp.d.ts:17),
// so the handler is the only boundary between model-authored JSON and the
// runner. Validators are pure and throw ConductRefusal with what was expected.
// ---------------------------------------------------------------------------

/** A refused call: invalid arguments or a limit the handler enforces. */
export class ConductRefusal extends Error {}

interface StringBounds {
  min?: number;
  max?: number;
}

function expectedLength(bounds: StringBounds): string {
  if (bounds.min !== undefined && bounds.max !== undefined) {
    return `${bounds.min}..${bounds.max}`;
  }
  if (bounds.min !== undefined) return `at least ${bounds.min}`;
  if (bounds.max !== undefined) return `at most ${bounds.max}`;
  return "any";
}

function readString(value: unknown, key: string, bounds: StringBounds): string {
  if (typeof value !== "string") {
    throw new ConductRefusal(`"${key}" must be a string (${expectedLength(bounds)} characters)`);
  }
  if (bounds.min !== undefined && value.length < bounds.min) {
    throw new ConductRefusal(
      `"${key}" must be ${expectedLength(bounds)} characters long (got ${value.length})`,
    );
  }
  if (bounds.max !== undefined && value.length > bounds.max) {
    throw new ConductRefusal(
      `"${key}" must be ${expectedLength(bounds)} characters long (got ${value.length})`,
    );
  }
  return value;
}

/** Required string argument; the MCP client does not coerce anything. */
export function expectString(
  args: Record<string, unknown>,
  key: string,
  bounds: StringBounds = {},
): string {
  const value = args[key];
  if (value === undefined) throw new ConductRefusal(`"${key}" is required`);
  return readString(value, key, bounds);
}

/** Optional string argument: absent stays absent, present is validated. */
export function optionalString(
  args: Record<string, unknown>,
  key: string,
  bounds: StringBounds = {},
): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  return readString(value, key, bounds);
}

/** Required or defaulted integer argument with inclusive bounds. */
export function expectInt(
  args: Record<string, unknown>,
  key: string,
  bounds: { min?: number; max?: number; fallback?: number } = {},
): number {
  const value = args[key];
  if (value === undefined) {
    if (bounds.fallback !== undefined) return bounds.fallback;
    throw new ConductRefusal(`"${key}" is required`);
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new ConductRefusal(`"${key}" must be an integer`);
  }
  if (bounds.min !== undefined && value < bounds.min) {
    throw new ConductRefusal(`"${key}" must be >= ${bounds.min} (got ${value})`);
  }
  if (bounds.max !== undefined && value > bounds.max) {
    throw new ConductRefusal(`"${key}" must be <= ${bounds.max} (got ${value})`);
  }
  return value;
}

/** Required or defaulted string enum argument. */
export function expectEnum<T extends string>(
  args: Record<string, unknown>,
  key: string,
  values: readonly T[],
  fallback?: T,
): T {
  const value = args[key];
  if (value === undefined) {
    if (fallback !== undefined) return fallback;
    throw new ConductRefusal(`"${key}" is required`);
  }
  if (typeof value !== "string" || !(values as readonly string[]).includes(value)) {
    throw new ConductRefusal(`"${key}" must be one of ${values.join(", ")}`);
  }
  return value as T;
}

/** Optional array of strings with a cap on items and on each item's length. */
export function expectStringArray(
  args: Record<string, unknown>,
  key: string,
  bounds: { maxItems?: number; maxLength?: number } = {},
): string[] | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new ConductRefusal(`"${key}" must be an array of strings`);
  }
  if (bounds.maxItems !== undefined && value.length > bounds.maxItems) {
    throw new ConductRefusal(`"${key}" must have at most ${bounds.maxItems} items`);
  }
  return value.map((item, index) => {
    if (typeof item !== "string") {
      throw new ConductRefusal(`"${key}[${index}]" must be a string`);
    }
    if (bounds.maxLength !== undefined && item.length > bounds.maxLength) {
      throw new ConductRefusal(`"${key}[${index}]" must be at most ${bounds.maxLength} characters`);
    }
    return item;
  });
}

/** Validated arguments of one tool, shaped for the operation body. */
export type ConductToolInput =
  | {
      readonly tool: "spawn";
      readonly title: string;
      readonly goal: string;
      readonly doneWhen?: string;
      readonly agent: string;
      readonly model?: string;
      readonly mode: "read" | "change";
    }
  | { readonly tool: "send"; readonly child: string; readonly text: string }
  | { readonly tool: "wait"; readonly child: string; readonly timeoutMs: number }
  | { readonly tool: "observe"; readonly child?: string }
  | { readonly tool: "result"; readonly child: string }
  | { readonly tool: "cancel"; readonly child: string; readonly reason: string }
  | {
      readonly tool: "needs_person";
      readonly question: string;
      readonly klass: 1 | 2 | 3;
      readonly options?: string[];
    }
  | {
      readonly tool: "plan_update";
      readonly markdown: string;
      readonly mode: "append" | "replace";
      readonly reason: string;
    };

/** Parses one tool's raw arguments; unknown keys are ignored by construction. */
export function parseConductArgs(
  tool: ConductToolName,
  raw: Record<string, unknown>,
): ConductToolInput {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConductRefusal(`${tool}: arguments must be an object`);
  }
  try {
    switch (tool) {
      case "spawn":
        return {
          tool,
          title: expectString(raw, "title", { min: 1, max: 200 }),
          goal: expectString(raw, "goal", { min: 1, max: 8000 }),
          doneWhen: optionalString(raw, "done_when", { max: 2000 }),
          agent: expectString(raw, "agent", { min: 1 }),
          model: optionalString(raw, "model", { min: 1 }),
          mode: expectEnum(raw, "mode", ["read", "change"] as const, "read"),
        };
      case "send":
        return {
          tool,
          child: expectString(raw, "child", { min: 1 }),
          text: expectString(raw, "text", { min: 1, max: 8000 }),
        };
      case "wait":
        return {
          tool,
          child: expectString(raw, "child", { min: 1 }),
          timeoutMs: expectInt(raw, "timeout_ms", { min: 1000, max: 600000, fallback: 120000 }),
        };
      case "observe":
        return { tool, child: optionalString(raw, "child", { min: 1 }) };
      case "result":
        return { tool, child: expectString(raw, "child", { min: 1 }) };
      case "cancel":
        return {
          tool,
          child: expectString(raw, "child", { min: 1 }),
          reason: expectString(raw, "reason", { min: 1, max: 500 }),
        };
      case "needs_person": {
        const klass = expectInt(raw, "class", { min: 1, max: 3 });
        if (klass !== 1 && klass !== 2 && klass !== 3) {
          throw new ConductRefusal('"class" must be one of 1, 2, 3');
        }
        return {
          tool,
          question: expectString(raw, "question", { min: 1, max: 2000 }),
          klass,
          options: expectStringArray(raw, "options", { maxItems: 5, maxLength: 200 }),
        };
      }
      case "plan_update":
        return {
          tool,
          markdown: expectString(raw, "markdown", { min: 1, max: 100000 }),
          mode: expectEnum(raw, "mode", ["append", "replace"] as const, "append"),
          reason: expectString(raw, "reason", { min: 1, max: 500 }),
        };
    }
  } catch (error) {
    if (error instanceof ConductRefusal) {
      throw new ConductRefusal(`${tool}: invalid arguments: ${error.message}`);
    }
    throw error;
  }
}

/**
 * Run facts that limit checks need. The conductor loop builds this from its
 * in-memory state under the conductor lock; tests provide fakes.
 */
export interface ConductToolState {
  readonly waiting: boolean;
  readonly children: readonly ConductChildView[];
  /** Live agent list of the project (agent.list), matched case-insensitively. */
  readonly agents: readonly AgentRef[];
  readonly workspaceFor: (agent: string) => AgentWorkspace | undefined;
  readonly workDir: string;
  readonly turns: number;
  readonly maxTurns: number;
  readonly maxActiveChildren: number;
  readonly maxChildrenTotal: number;
  readonly maxCost?: number;
  readonly spentCost: number;
  readonly costKnown: boolean;
}

function findChild(state: ConductToolState, id: string): ConductChildView {
  const child = state.children.find((entry) => entry.id === id);
  if (child === undefined) throw new ConductRefusal(`unknown child "${id}"`);
  return child;
}

function assertMutableChild(child: ConductChildView): void {
  if (isTerminalChildStatus(child.status)) {
    throw new ConductRefusal(
      `child ${child.id} is ${child.status}; terminal children are immutable`,
    );
  }
}

/**
 * The table guard of one requested status change. A status with no outgoing
 * transitions is the existing "terminal children are immutable" refusal; any
 * other unlisted move names both ends.
 */
function assertChildTransition(
  child: ConductChildView,
  to: ConductChildStatus,
  tool: ConductToolName,
): void {
  if (canTransitionChild(child.status, to)) return;
  if (CONDUCT_CHILD_TRANSITIONS[child.status].length === 0) {
    throw new ConductRefusal(
      `child ${child.id} is ${child.status}; terminal children are immutable`,
    );
  }
  throw new ConductRefusal(`${tool}: child ${child.id} cannot move ${child.status} -> ${to}`);
}

function assertNotWaiting(state: ConductToolState, tool: ConductToolName): void {
  if (state.waiting) throw new ConductRefusal(`${tool}: the run is waiting for a human answer`);
}

function assertTurnBudget(state: ConductToolState, tool: ConductToolName): void {
  if (state.turns >= state.maxTurns) {
    throw new ConductRefusal(`${tool}: conductor turn limit reached (${state.maxTurns})`);
  }
}

/** One change child in the tree: any other non-terminal change child blocks it. */
/** With a cost cap, at most one paid child turn may be in flight at a time. */
function assertOnePaidChild(
  state: ConductToolState,
  tool: ConductToolName,
  selfId?: string,
): void {
  if (state.maxCost === undefined) return;
  const inFlight = state.children.find(
    (child) =>
      child.id !== selfId &&
      (child.status === "running" || child.status === "starting"),
  );
  if (inFlight !== undefined) {
    throw new ConductRefusal(
      `${tool}: --max-cost allows one in-flight paid child turn; ${inFlight.id} is ${inFlight.status}`,
    );
  }
}

function assertNoOtherChangeChild(
  state: ConductToolState,
  tool: ConductToolName,
  selfId?: string,
): void {
  const other = state.children.find(
    (child) =>
      child.mode === "change" &&
      !isTerminalChildStatus(child.status) &&
      child.id !== selfId,
  );
  if (other !== undefined) {
    throw new ConductRefusal(
      `${tool}: another change child is not terminal: ${other.id} (${other.status})`,
    );
  }
}

function findAgent(state: ConductToolState, id: string): AgentRef {
  const agent = state.agents.find((entry) => entry.id.toLowerCase() === id.toLowerCase());
  if (agent === undefined) throw new ConductRefusal(`unknown agent "${id}"`);
  return agent;
}

/**
 * The child session directory must resolve inside the run directory after
 * realpath; resolveSessionDirectory owns that check and this maps its error to
 * a refusal that never echoes a path outside the worktree.
 */
function assertSessionDirectory(state: ConductToolState, agent: string): void {
  try {
    resolveSessionDirectory(state.workDir, state.workspaceFor(agent), agent);
  } catch {
    throw new ConductRefusal(`agent "${agent}": workspace is not usable inside the run directory`);
  }
}

/** A change child writes the tree, so a read-only workspace refuses it. */
function assertChangeWorkspace(state: ConductToolState, agent: string): void {
  if (state.workspaceFor(agent)?.kind === "read-only") {
    throw new ConductRefusal(
      `agent "${agent}" has a read-only workspace; a change child is refused`,
    );
  }
}

function assertModelRef(model: string | undefined, tool: ConductToolName): void {
  if (model !== undefined && !MODEL_REF.test(model)) {
    throw new ConductRefusal(`${tool}: invalid model reference "${model}" (expected provider/model)`);
  }
}

/**
 * Budget is checked before any paid work starts. Unknown cost never becomes
 * zero: with --max-cost an unknown price or unknown spend is a refusal.
 */
function assertBudget(
  state: ConductToolState,
  tool: ConductToolName,
  model?: string,
): void {
  if (state.maxCost === undefined) return;
  if (!state.costKnown) {
    throw new ConductRefusal(`${tool}: run cost is unknown; --max-cost cannot be enforced safely`);
  }
  if (state.spentCost >= state.maxCost) {
    throw new ConductRefusal(
      `${tool}: budget exhausted ($${state.spentCost.toFixed(4)} >= $${state.maxCost.toFixed(4)})`,
    );
  }
  if (model === undefined) {
    throw new ConductRefusal(`${tool}: no model to price; --max-cost requires a known model price`);
  }
  try {
    preflightCostCap(state.maxCost, [model], tool);
  } catch (error) {
    throw new ConductRefusal(error instanceof Error ? error.message : String(error));
  }
}

/** The resolved PLAN.md target: the real run directory, the file and its size. */
export interface PlanTarget {
  /** realpath of the run directory */
  dir: string;
  /** absolute path of PLAN.md under it */
  file: string;
  exists: boolean;
  size: number;
}

/**
 * Resolves the only writable contract file. The tool has no path argument:
 * the target is exactly <workDir>/PLAN.md, and a symlink may not escape the
 * run directory after realpath.
 */
export function resolvePlanTarget(workDir: string): PlanTarget {
  let dir: string;
  try {
    dir = fs.realpathSync(workDir);
  } catch {
    throw new ConductRefusal("plan_update: the run directory does not exist");
  }
  const file = path.join(dir, "PLAN.md");
  let exists = false;
  let size = 0;
  try {
    const link = fs.lstatSync(file);
    exists = true;
    if (link.isSymbolicLink()) {
      let resolved: string;
      try {
        resolved = fs.realpathSync(file);
      } catch {
        throw new ConductRefusal("plan_update: PLAN.md is a dangling symlink");
      }
      if (resolved !== dir && !resolved.startsWith(dir + path.sep)) {
        throw new ConductRefusal("plan_update: PLAN.md resolves outside the run directory");
      }
    }
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new ConductRefusal("plan_update: PLAN.md is not a regular file");
    size = stat.size;
  } catch (error) {
    if (error instanceof ConductRefusal) throw error;
    if (exists || (error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new ConductRefusal("plan_update: PLAN.md is not readable");
    }
  }
  return { dir, file, exists, size };
}

/** PLAN.md is the only writable contract file: inside the run dir, bounded. */
function assertPlanTarget(
  workDir: string,
  markdown: string,
  mode: "append" | "replace",
): void {
  const target = resolvePlanTarget(workDir);
  const total = (mode === "append" ? target.size : 0) + Buffer.byteLength(markdown, "utf-8");
  if (total > CONDUCT_PLAN_MAX_BYTES) {
    throw new ConductRefusal(
      `plan_update: PLAN.md would exceed ${CONDUCT_PLAN_MAX_BYTES} bytes (${total})`,
    );
  }
}

/**
 * State-level limits for one parsed call: children of this run, caps, one
 * change child, live agents, workspace, price and budget. Pure apart from the
 * filesystem checks resolveSessionDirectory and PLAN.md need.
 */
export function checkConductCall(input: ConductToolInput, state: ConductToolState): void {
  switch (input.tool) {
    case "spawn": {
      assertTurnBudget(state, input.tool);
      assertNotWaiting(state, input.tool);
      const agent = findAgent(state, input.agent);
      assertSessionDirectory(state, agent.id);
      if (input.mode === "change") {
        assertChangeWorkspace(state, agent.id);
        assertNoOtherChangeChild(state, input.tool);
      }
      const active = state.children.filter(
        (child) => !isTerminalChildStatus(child.status),
      ).length;
      if (active >= state.maxActiveChildren) {
        throw new ConductRefusal(
          `spawn: active child limit reached (${state.maxActiveChildren})`,
        );
      }
      if (state.children.length >= state.maxChildrenTotal) {
        throw new ConductRefusal(`spawn: total child limit reached (${state.maxChildrenTotal})`);
      }
      assertModelRef(input.model, input.tool);
      assertBudget(state, input.tool, input.model ?? agent.model);
      assertOnePaidChild(state, input.tool);
      return;
    }
    case "send": {
      assertTurnBudget(state, input.tool);
      assertNotWaiting(state, input.tool);
      const child = findChild(state, input.child);
      // Two sources, both in the table: idle resumes the live child, failed
      // revives it once as a rework. Every other status keeps its old refusal.
      if (child.status !== "idle" && child.status !== "failed") {
        throw new ConductRefusal(
          `send: child ${child.id} is ${child.status}; only an idle child takes a new message`,
        );
      }
      assertChildTransition(child, "running", input.tool);
      if (child.status === "failed" && childAttempts(child) >= CHILD_MAX_ATTEMPTS) {
        throw new ConductRefusal(
          `send: child ${child.id} already used ${CHILD_MAX_ATTEMPTS} attempts; ` +
            "a failed child is revived at most once (cancel it instead)",
        );
      }
      if (child.mode === "change") {
        assertChangeWorkspace(state, child.agent);
        assertNoOtherChangeChild(state, input.tool, child.id);
      }
      assertSessionDirectory(state, child.agent);
      assertBudget(state, input.tool, child.model);
      assertOnePaidChild(state, input.tool, child.id);
      return;
    }
    case "wait": {
      assertNotWaiting(state, input.tool);
      assertSessionDirectory(state, findChild(state, input.child).agent);
      return;
    }
    case "observe": {
      if (input.child !== undefined) {
        assertSessionDirectory(state, findChild(state, input.child).agent);
      }
      return;
    }
    case "result": {
      assertNotWaiting(state, input.tool);
      const child = findChild(state, input.child);
      assertMutableChild(child);
      if (child.mode === "change") {
        assertChangeWorkspace(state, child.agent);
        assertNoOtherChangeChild(state, input.tool, child.id);
      }
      assertSessionDirectory(state, child.agent);
      return;
    }
    case "cancel": {
      assertNotWaiting(state, input.tool);
      const child = findChild(state, input.child);
      // The table allows cancel from every live status and from the terminal
      // failed/lost; done and cancelled stay immutable.
      assertChildTransition(child, "cancelled", input.tool);
      return;
    }
    case "needs_person": {
      assertNotWaiting(state, input.tool);
      const busy = state.children.find(
        (child) => child.status === "running" || child.status === "gating",
      );
      if (busy !== undefined) {
        throw new ConductRefusal(
          `needs_person: child ${busy.id} is ${busy.status}; wait for it or cancel it first`,
        );
      }
      return;
    }
    case "plan_update": {
      assertNotWaiting(state, input.tool);
      assertPlanTarget(state.workDir, input.markdown, input.mode);
      return;
    }
  }
}

/** Clips a model-facing text to a declared limit, marking the cut. */
export function clipConductText(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return `${value.slice(0, Math.max(0, limit - 1))}…`;
}

/** One tool call as the runner sees it. */
export interface ConductCall {
  readonly tool: ConductToolName;
  /** Raw arguments as sent by the model. */
  readonly args: Record<string, unknown>;
  /** The same arguments after validation, shaped for the operation body. */
  readonly input: ConductToolInput;
  /** Abort signal of the current conductor turn; long operations must honor it. */
  readonly signal?: AbortSignal;
  /** Absolute deadline (ms since epoch) of the current conductor turn. */
  readonly deadlineAt?: number;
}

export interface ConductOutcome {
  readonly text: string;
  readonly isError?: boolean;
  /** Detail of the end event; defaults to refused for isError and ok otherwise. */
  readonly status?: "ok" | "refused" | "error";
  /** Contract hash before a legal PLAN.md write, carried into the end event. */
  readonly hashBefore?: string;
  /** Contract hash after it. */
  readonly hashAfter?: string;
  /** End-event detail override, e.g. the reason of a plan update. */
  readonly detail?: string;
}

export interface ConductEventInput {
  readonly kind: "start" | "end" | "refused";
  readonly tool?: ConductToolName;
  readonly detail?: string;
  readonly hashBefore?: string;
  readonly hashAfter?: string;
}

/**
 * Everything the tool surface may touch. The conductor loop implements it over
 * the run state and injects it into buildConductTools; tests pass fakes.
 */
export interface ConductDeps {
  /** Session that owns this surface; a call from any other session is refused. */
  conductorSessionID(): string | undefined;
  /** Conductor mutex: serializes check-then-act of mutating handlers. */
  withLock<T>(run: () => Promise<T> | T): Promise<T>;
  /** Abort signal of the current conductor turn. */
  turnSignal(): AbortSignal | undefined;
  /** Absolute deadline of the current conductor turn. */
  turnDeadlineAt(): number | undefined;
  /** Marks that the current turn called a tool (drives the continuation decision). */
  noteToolCall(): void;
  /** Appends one event to run.json (bounded) and the full jsonl journal. */
  recordEvent(event: ConductEventInput): void;
  /** Persists run.json after a handler changed conductor state. */
  checkpoint(): void;
  /** Snapshot of the run facts the limit checks read (children, agents, budget). */
  toolState(): ConductToolState;
  /** Operation body; each tool replaces the placeholder as it lands. */
  execute(call: ConductCall): Promise<ConductOutcome>;
}

export function buildConductTools(deps: ConductDeps): ClientMcpTool[] {
  return CONDUCT_TOOL_DEFINITIONS.map((definition) => ({
    name: definition.name,
    description: definition.description,
    inputSchema: definition.inputSchema,
    handler: (args, ctx) => handleConductTool(deps, definition, args, ctx),
  }));
}

/**
 * The single wrapper of every tool: authorize the caller, journal start/end,
 * serialize validation, then hand the call to the operation body.
 *
 * Validation is a read of the run state, so for mutating tools it runs under
 * the conductor lock together with the limits it checks. The operation itself
 * is not wrapped: a long spawn or gate takes the lock only for its own
 * check-then-act sections, so the mutex is never held across I/O. A foreign
 * session gets one answer and learns nothing about the run.
 */
export async function handleConductTool(
  deps: ConductDeps,
  definition: ConductToolDefinition,
  args: Record<string, unknown>,
  ctx: ClientMcpToolContext,
): Promise<ClientMcpToolResult> {
  const caller = ctx.sessionID;
  const conductor = deps.conductorSessionID();
  if (caller === undefined || conductor === undefined || caller !== conductor) {
    await deps.withLock(() => {
      deps.recordEvent({
        kind: "refused",
        tool: definition.name,
        detail: "caller is not the conductor session",
      });
      deps.checkpoint();
    });
    return { content: [{ type: "text", text: "not authorized" }], isError: true };
  }

  deps.noteToolCall();
  deps.recordEvent({ kind: "start", tool: definition.name });
  deps.checkpoint();

  const validate = (): ConductCall => {
    const input = parseConductArgs(definition.name, args);
    checkConductCall(input, deps.toolState());
    return {
      tool: definition.name,
      args,
      input,
      signal: deps.turnSignal(),
      deadlineAt: deps.turnDeadlineAt(),
    };
  };

  let call: ConductCall;
  try {
    call = definition.mutating ? await deps.withLock(validate) : validate();
  } catch (error) {
    if (error instanceof ConductRefusal) {
      deps.recordEvent({ kind: "end", tool: definition.name, detail: "refused" });
      deps.checkpoint();
      return { content: [{ type: "text", text: error.message }], isError: true };
    }
    const message = error instanceof Error ? error.message : String(error);
    deps.recordEvent({ kind: "end", tool: definition.name, detail: `error: ${message}` });
    deps.checkpoint();
    return {
      content: [{ type: "text", text: `${definition.name} failed: ${message}` }],
      isError: true,
    };
  }

  try {
    const outcome = await deps.execute(call);
    const text =
      definition.name === "observe"
        ? clipConductText(outcome.text, CONDUCT_OBSERVE_MAX_CHARS)
        : outcome.text;
    deps.recordEvent({
      kind: "end",
      tool: definition.name,
      detail: outcome.detail ?? outcome.status ?? (outcome.isError ? "refused" : "ok"),
      ...(outcome.hashBefore === undefined ? {} : { hashBefore: outcome.hashBefore }),
      ...(outcome.hashAfter === undefined ? {} : { hashAfter: outcome.hashAfter }),
    });
    deps.checkpoint();
    return {
      content: [{ type: "text", text }],
      ...(outcome.isError ? { isError: true } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.recordEvent({
      kind: "end",
      tool: definition.name,
      detail: `error: ${message}`,
    });
    deps.checkpoint();
    return {
      content: [{ type: "text", text: `${definition.name} failed: ${message}` }],
      isError: true,
    };
  }
}
