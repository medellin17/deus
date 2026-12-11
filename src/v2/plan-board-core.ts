import { createHash } from "node:crypto";

import type { StackPlan, StackPlanCard, StackPlanKind } from "./stack-plan.ts";

/**
 * Pure core of the plan-board adapter (PLAN C3): layering, full serial-edge
 * rule, kind normalization, task snapshots, markers and the mapping file
 * format. No fs, no Board, no clock — the only effect is SHA-256.
 */

export interface PlanBoardCard {
  cardId: string;
  index: number;
  layer: number;
  kind: StackPlanKind;
  files?: string[];
  /** Plan deps (`cardId`s), as declared. */
  dependsOn: string[];
  /** Synthetic edges: pairs with no plan-dependency path whose files may overlap. */
  serialDependsOn: string[];
  /** Plan deps then serial edges, plan order, duplicate-free. */
  effectiveDependsOn: string[];
}

export interface PlanBoardLayout {
  planGoal: string;
  layers: number;
  /** Plan order. */
  cards: PlanBoardCard[];
}

export interface PlanBoardTaskRef {
  cardId: string;
  taskId: string;
  title: string;
  kind: StackPlanKind;
  files?: string[];
  layer: number;
  dependsOn: string[];
  serialDependsOn: string[];
}

export interface PlanBoardMapping {
  version: 1;
  team: string;
  teamId: string;
  planFile: string;
  planHash: string;
  planGoal: string;
  createdAt: string;
  maxParallel: number;
  tasks: PlanBoardTaskRef[];
}

export type ParseMappingResult =
  | { ok: true; mapping: PlanBoardMapping }
  | { ok: false; reason: string };

/** SHA-256 (lowercase hex) of the exact plan bytes. */
export function planHashOf(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The single place `kind` is resolved: missing means exploratory. */
export function resolveCardKind(card: StackPlanCard): StackPlanKind {
  return card.kind ?? "exploratory";
}

function pathSegments(value: string): string[] {
  return value
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/{2,}/g, "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
}

function pathsOverlap(left: string, right: string): boolean {
  const a = pathSegments(left);
  const b = pathSegments(right);
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  // One path is a prefix (ancestor-or-equal) of the other.
  return true;
}

/**
 * `undefined` on either side means "not declared", which never proves
 * disjointness — so it overlaps (`true`, the safe direction). Otherwise the
 * lists overlap when any pair is equal or an ancestor/descendant by segments.
 */
export function filesOverlap(left?: string[], right?: string[]): boolean {
  if (left === undefined || right === undefined) return true;
  return left.some((a) => right.some((b) => pathsOverlap(a, b)));
}

/** Transitive plan-dependency ancestors of each card, by index. */
function ancestorSets(plan: StackPlan): Set<number>[] {
  const indexById = new Map(plan.cards.map((card, index) => [card.id, index] as const));
  const ancestors: Set<number>[] = [];
  plan.cards.forEach((card, index) => {
    const set = new Set<number>();
    for (const depId of card.dependsOn) {
      const depIndex = indexById.get(depId);
      if (depIndex === undefined) continue;
      set.add(depIndex);
      for (const ancestor of ancestors[depIndex] ?? []) set.add(ancestor);
    }
    ancestors[index] = set;
  });
  return ancestors;
}

/**
 * Layers from plan deps only (`0` without deps, else `1 + max(dep layers)`;
 * the plan parser guarantees deps are earlier). Serial edges never change a
 * layer. The serial rule is the full PLAN §1.4(3) predicate: for every pair
 * `i < j` (plan order) with no dependency path either way and overlapping
 * files, `j` depends on `i`. Such an edge cannot close a cycle: a path back
 * from `i` to `j` (or `j` to `i`) is exactly what the predicate excludes.
 */
export function planBoardLayout(plan: StackPlan): PlanBoardLayout {
  const indexById = new Map(plan.cards.map((card, index) => [card.id, index] as const));
  const layers: number[] = [];
  plan.cards.forEach((card) => {
    let layer = 0;
    for (const depId of card.dependsOn) {
      const depIndex = indexById.get(depId);
      if (depIndex !== undefined) layer = Math.max(layer, (layers[depIndex] ?? 0) + 1);
    }
    layers.push(layer);
  });

  const ancestors = ancestorSets(plan);
  const serial: string[][] = plan.cards.map(() => []);
  for (let j = 0; j < plan.cards.length; j += 1) {
    for (let i = 0; i < j; i += 1) {
      const ordered = ancestors[j].has(i) || ancestors[i].has(j);
      if (ordered) continue;
      if (filesOverlap(plan.cards[i].files, plan.cards[j].files)) {
        serial[j].push(plan.cards[i].id);
      }
    }
  }

  const byPlanOrder = (ids: string[]): string[] =>
    [...ids].sort(
      (a, b) => (indexById.get(a) ?? Number.MAX_SAFE_INTEGER) - (indexById.get(b) ?? Number.MAX_SAFE_INTEGER),
    );

  const cards: PlanBoardCard[] = plan.cards.map((card, index) => {
    const effective: string[] = [];
    for (const dep of [...byPlanOrder(card.dependsOn), ...byPlanOrder(serial[index])]) {
      if (!effective.includes(dep)) effective.push(dep);
    }
    const boardCard: PlanBoardCard = {
      cardId: card.id,
      index,
      layer: layers[index],
      kind: resolveCardKind(card),
      dependsOn: [...card.dependsOn],
      serialDependsOn: byPlanOrder(serial[index]),
      effectiveDependsOn: effective,
    };
    if (card.files !== undefined) boardCard.files = [...card.files];
    return boardCard;
  });

  return {
    planGoal: plan.goal,
    layers: cards.length === 0 ? 0 : Math.max(...cards.map((card) => card.layer)) + 1,
    cards,
  };
}

/** First goal line of every adapter-created task; `plan` is the 16-char hash prefix. */
export function markerLine(card: PlanBoardCard, planHash: string): string {
  return `[fanout-c1 card=${card.cardId} plan=${planHash.slice(0, 16)} kind=${card.kind} layer=${card.layer}]`;
}

const MARKER_PATTERN =
  /^\[fanout-c1 card=([^\s[\]]+) plan=([0-9a-f]{16}) kind=(?:mechanical|exploratory) layer=\d+\]$/;

/** Strict marker parse, first goal line only. */
export function parseMarker(goal: string): { cardId: string; planHash16: string } | undefined {
  const firstLine = goal.split("\n", 1)[0].replace(/\r$/, "");
  const match = MARKER_PATTERN.exec(firstLine);
  if (match === null) return undefined;
  return { cardId: match[1], planHash16: match[2] };
}

/**
 * Deterministic task snapshot for one card. `priority` decreases with the
 * card index (`plan.cards.length - index`, PLAN §1.4(6)); the goal starts
 * with the marker line, then the card's What/How/Checks/Files/Kind/deps and
 * its degradation and rollback notes.
 */
export function buildCardTask(
  card: PlanBoardCard,
  plan: StackPlan,
  planHash: string,
): { title: string; goal: string; doneWhen: string; priority: number } {
  const planCard = plan.cards.find((candidate) => candidate.id === card.cardId);
  if (planCard === undefined) {
    throw new Error(`plan has no card ${card.cardId}`);
  }
  const lines: string[] = [
    markerLine(card, planHash),
    `What: ${planCard.what}`,
    "How:",
    ...planCard.how.map((step, index) => `${index + 1}. ${step}`),
    "Checks:",
    ...planCard.checks.map((check) => `- ${check}`),
    `Files: ${card.files === undefined ? "not declared" : card.files.join(", ")}`,
    `Kind: ${card.kind}`,
    `Plan deps: ${card.dependsOn.length === 0 ? "-" : card.dependsOn.join(", ")}`,
    `Degradation: ${planCard.degradation}`,
    `Rollback: ${planCard.rollback}`,
  ];
  return {
    title: planCard.title,
    goal: lines.join("\n"),
    doneWhen: planCard.checks.join(" | "),
    priority: plan.cards.length - card.index,
  };
}

function canonicalMapping(mapping: PlanBoardMapping): PlanBoardMapping {
  return {
    version: 1,
    team: mapping.team,
    teamId: mapping.teamId,
    planFile: mapping.planFile,
    planHash: mapping.planHash,
    planGoal: mapping.planGoal,
    createdAt: mapping.createdAt,
    maxParallel: mapping.maxParallel,
    tasks: mapping.tasks.map((task) => {
      const ref: PlanBoardTaskRef = {
        cardId: task.cardId,
        taskId: task.taskId,
        title: task.title,
        kind: task.kind,
        layer: task.layer,
        dependsOn: [...task.dependsOn],
        serialDependsOn: [...task.serialDependsOn],
      };
      if (task.files !== undefined) ref.files = [...task.files];
      return ref;
    }),
  };
}

/** Canonical mapping bytes: fixed key order, plan-order tasks, trailing newline. */
export function serializeMapping(mapping: PlanBoardMapping): string {
  return `${JSON.stringify(canonicalMapping(mapping), null, 2)}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function reject(reason: string): ParseMappingResult {
  return { ok: false, reason };
}

/**
 * Strict mapping parse (PLAN §1.4(12)): structure and field consistency only
 * — board reconciliation is the shell's job. `expected.planFile` is the
 * source plan file (e.g. `plan.json`): `mapping.planFile` must equal it
 * exactly. Checking the mapping file name (`<planHash>.json` stem equals the
 * pinned hash) is the responsibility of the file reader in the shell (C4),
 * not of this parser.
 */
export function parseMapping(
  text: string,
  expected: { teamId: string; planHash: string; planFile: string },
): ParseMappingResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return reject(`mapping is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(raw)) return reject("mapping must be a JSON object");

  const topLevel = new Set([
    "version", "team", "teamId", "planFile", "planHash", "planGoal", "createdAt", "maxParallel", "tasks",
  ]);
  for (const key of Object.keys(raw)) {
    if (!topLevel.has(key)) return reject(`mapping has unknown field ${key}`);
  }
  if (raw.version !== 1) return reject("mapping.version must be 1");

  const nonEmpty = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim().length > 0 ? value : undefined;

  const team = nonEmpty(raw.team);
  if (team === undefined) return reject("mapping.team must be a non-empty string");
  const teamId = nonEmpty(raw.teamId);
  if (teamId === undefined) return reject("mapping.teamId must be a non-empty string");
  if (teamId !== expected.teamId) {
    return reject(`mapping.teamId ${teamId} does not match expected team ${expected.teamId}`);
  }
  const planFile = nonEmpty(raw.planFile);
  if (planFile === undefined) return reject("mapping.planFile must be a non-empty string");
  if (planFile !== expected.planFile) {
    return reject(`mapping.planFile ${planFile} does not match expected plan file ${expected.planFile}`);
  }
  const planGoal = nonEmpty(raw.planGoal);
  if (planGoal === undefined) return reject("mapping.planGoal must be a non-empty string");
  const createdAt = nonEmpty(raw.createdAt);
  if (createdAt === undefined) return reject("mapping.createdAt must be a non-empty string");
  if (Number.isNaN(Date.parse(createdAt))) return reject("mapping.createdAt must be a date-time string");

  if (typeof raw.planHash !== "string" || !/^[0-9a-f]{64}$/.test(raw.planHash)) {
    return reject("mapping.planHash must be a 64-char lowercase hex SHA-256");
  }
  if (raw.planHash !== expected.planHash) {
    return reject("mapping.planHash does not match the expected plan hash");
  }
  if (
    typeof raw.maxParallel !== "number" ||
    !Number.isInteger(raw.maxParallel) ||
    raw.maxParallel < 1 ||
    raw.maxParallel > 8
  ) {
    return reject("mapping.maxParallel must be an integer 1..8");
  }

  if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) {
    return reject("mapping.tasks must be a non-empty array");
  }

  const taskKeys = new Set([
    "cardId", "taskId", "title", "kind", "files", "layer", "dependsOn", "serialDependsOn",
  ]);
  const seenCards = new Set<string>();
  const seenTasks = new Set<string>();
  const tasks: PlanBoardTaskRef[] = [];
  for (let position = 0; position < raw.tasks.length; position += 1) {
    const item: unknown = raw.tasks[position];
    const where = `mapping.tasks[${position}]`;
    if (!isRecord(item)) return reject(`${where} must be an object`);
    for (const key of Object.keys(item)) {
      if (!taskKeys.has(key)) return reject(`${where} has unknown field ${key}`);
    }
    if (typeof item.cardId !== "string" || item.cardId.trim().length === 0) {
      return reject(`${where}.cardId must be a non-empty string`);
    }
    if (seenCards.has(item.cardId)) return reject(`${where}.cardId ${item.cardId} is duplicated`);
    seenCards.add(item.cardId);
    if (typeof item.taskId !== "string" || !/^bt-\S+$/.test(item.taskId)) {
      return reject(`${where}.taskId must have the bt- prefix`);
    }
    if (seenTasks.has(item.taskId)) return reject(`${where}.taskId ${item.taskId} is duplicated`);
    seenTasks.add(item.taskId);
    if (typeof item.title !== "string" || item.title.trim().length === 0) {
      return reject(`${where}.title must be a non-empty string`);
    }
    if (item.kind !== "mechanical" && item.kind !== "exploratory") {
      return reject(`${where}.kind must be mechanical or exploratory`);
    }
    if (item.files !== undefined && !isStringArray(item.files)) {
      return reject(`${where}.files must be an array of strings`);
    }
    if (typeof item.layer !== "number" || !Number.isInteger(item.layer) || item.layer < 0) {
      return reject(`${where}.layer must be a non-negative integer`);
    }
    if (!isStringArray(item.dependsOn)) return reject(`${where}.dependsOn must be an array of strings`);
    if (!isStringArray(item.serialDependsOn)) {
      return reject(`${where}.serialDependsOn must be an array of strings`);
    }
    const ref: PlanBoardTaskRef = {
      cardId: item.cardId,
      taskId: item.taskId,
      title: item.title,
      kind: item.kind,
      layer: item.layer,
      dependsOn: [...item.dependsOn],
      serialDependsOn: [...item.serialDependsOn],
    };
    if (item.files !== undefined) ref.files = [...item.files];
    tasks.push(ref);
  }

  return {
    ok: true,
    mapping: {
      version: 1,
      team,
      teamId,
      planFile,
      planHash: raw.planHash,
      planGoal,
      createdAt,
      maxParallel: raw.maxParallel,
      tasks,
    },
  };
}
