export const STACK_PLAN_PATH = "PLAN.md";
export const STACK_PLAN_JSON_PATH = "plan.json";

const MAX_CARDS = 8;
const MAX_GOAL_CHARS = 1_000;
const MAX_TITLE_CHARS = 200;
const MAX_TEXT_CHARS = 4_000;
const MAX_LIST_ITEMS = 20;
const MAX_FILES = 20;
const MAX_FILE_CHARS = 200;
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const GLOB_PATTERN = /[*?[\]{}]/;

/**
 * A structurally valid plan that exceeds the card ceiling. The runner turns
 * this into a plan rework instead of a failed run: the planner can merge cards.
 */
export class PlanCardLimitError extends Error {
  constructor(readonly count: number) {
    super(`cards must contain 1..${MAX_CARDS} items, got ${count}`);
  }
}

/**
 * A structurally valid fresh plan whose mechanical cards declare no `files`.
 * The runner turns this into a plan rework instead of a failed run: the
 * planner can fill in the scope. Legacy reads never throw this.
 */
export class PlanScopeError extends Error {
  constructor(readonly cards: string[]) {
    super(`mechanical cards must declare files: ${cards.join(", ")}`);
  }
}

/**
 * Fresh-plan scope check, called separately from parsing/validation so that
 * legacy `plan.json` reads (via {@link validateStackPlan}) stay unaffected.
 */
export function assertMechanicalScope(plan: StackPlan): void {
  const cards = plan.cards
    .filter((card) => card.kind === "mechanical" && card.files === undefined)
    .map((card) => card.id);
  if (cards.length === 0) return;
  throw new PlanScopeError(cards);
}

export type StackPlanKind = "mechanical" | "exploratory";

export interface StackPlanCard {
  id: string;
  title: string;
  why: string;
  what: string;
  how: string[];
  dependsOn: string[];
  degradation: string;
  checks: string[];
  rollback: string;
  /** Optional for legacy plans; routing reads `kind ?? "exploratory"`. */
  kind?: StackPlanKind;
  /** Optional literal relative paths the card touches; absence means serial. */
  files?: string[];
}

export interface StackPlan {
  goal: string;
  cards: StackPlanCard[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, where: string, maxChars: number): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${where} must be a non-empty string`);
  }
  const text = value.trim();
  if (text.length > maxChars) throw new Error(`${where} must be at most ${maxChars} characters`);
  return text;
}

function singleLine(value: unknown, where: string, maxChars: number): string {
  const text = requiredString(value, where, maxChars);
  if (/[\r\n]/.test(text)) throw new Error(`${where} must be a single line`);
  return text;
}

function stringList(
  value: unknown,
  where: string,
  options: { min: number; max: number; maxChars: number },
): string[] {
  if (!Array.isArray(value) || value.length < options.min || value.length > options.max) {
    throw new Error(`${where} must contain ${options.min}..${options.max} items`);
  }
  return value.map((item, index) =>
    requiredString(item, `${where}[${index}]`, options.maxChars),
  );
}

/** `\` → `/`, drop leading `./`, collapse `//`, drop `.` segments. */
export function normalizeRepoPath(value: string): string {
  return value
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/{2,}/g, "/")
    .split("/")
    .filter((segment) => segment !== ".")
    .join("/");
}

/**
 * Validates and normalizes the optional per-card `files` declaration:
 * 1..20 literal relative paths, no globs, no `..`, no duplicates.
 */
function parseCardFiles(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_FILES) {
    throw new Error(`${where} must contain 1..${MAX_FILES} items`);
  }
  const files: string[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of value.entries()) {
    const itemWhere = `${where}[${index}]`;
    if (typeof raw !== "string" || raw.trim().length === 0) {
      throw new Error(`${itemWhere} must be a non-empty string`);
    }
    const text = raw.trim();
    if (text.length > MAX_FILE_CHARS) {
      throw new Error(`${itemWhere} must be at most ${MAX_FILE_CHARS} characters`);
    }
    if (/[\r\n]/.test(text)) {
      throw new Error(`${itemWhere} must be a single line`);
    }
    const path = normalizeRepoPath(text);
    if (path.length === 0) {
      throw new Error(`${itemWhere} must be a non-empty relative path`);
    }
    if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) {
      throw new Error(`${itemWhere} must be a relative path, got "${path}"`);
    }
    if (path.endsWith("/")) {
      throw new Error(`${itemWhere} must not end with "/"`);
    }
    if (path.split("/").includes("..")) {
      throw new Error(`${itemWhere} must not contain ".." segments`);
    }
    if (GLOB_PATTERN.test(path)) {
      throw new Error(`${itemWhere} must not contain glob characters`);
    }
    if (seen.has(path)) {
      throw new Error(`${itemWhere} duplicates "${path}"`);
    }
    seen.add(path);
    files.push(path);
  }
  return files;
}

/** Validates and normalizes the stack-only card schema. No agent/mode fields. */
export function validateStackPlan(value: unknown): StackPlan {
  if (!isRecord(value)) throw new Error("stack plan must be a JSON object");
  const goal = singleLine(value.goal, "goal", MAX_GOAL_CHARS);
  if (!Array.isArray(value.cards) || value.cards.length < 1) {
    throw new Error(`cards must contain 1..${MAX_CARDS} items`);
  }
  if (value.cards.length > MAX_CARDS) {
    throw new PlanCardLimitError(value.cards.length);
  }

  const seen = new Set<string>();
  const cards: StackPlanCard[] = [];
  for (const [index, raw] of value.cards.entries()) {
    const where = `cards[${index}]`;
    if (!isRecord(raw)) throw new Error(`${where} must be an object`);
    const id = singleLine(raw.id, `${where}.id`, 40);
    if (!ID_PATTERN.test(id)) {
      throw new Error(`${where}.id must be lowercase letters, digits and dashes (max 40 chars)`);
    }
    if (seen.has(id)) throw new Error(`${where}.id is duplicated: ${id}`);

    const dependsOn = stringList(raw.dependsOn, `${where}.dependsOn`, {
      min: 0,
      max: MAX_CARDS - 1,
      maxChars: 40,
    });
    if (new Set(dependsOn).size !== dependsOn.length) {
      throw new Error(`${where}.dependsOn contains duplicates`);
    }
    for (const dependency of dependsOn) {
      if (!ID_PATTERN.test(dependency)) throw new Error(`${where}.dependsOn has invalid id "${dependency}"`);
      if (!seen.has(dependency)) {
        throw new Error(`${where}.dependsOn must reference an earlier card: ${dependency}`);
      }
    }

    const card: StackPlanCard = {
      id,
      title: singleLine(raw.title, `${where}.title`, MAX_TITLE_CHARS),
      why: requiredString(raw.why, `${where}.why`, MAX_TEXT_CHARS),
      what: requiredString(raw.what, `${where}.what`, MAX_TEXT_CHARS),
      how: stringList(raw.how, `${where}.how`, {
        min: 1,
        max: MAX_LIST_ITEMS,
        maxChars: MAX_TEXT_CHARS,
      }),
      dependsOn,
      degradation: requiredString(raw.degradation, `${where}.degradation`, MAX_TEXT_CHARS),
      checks: stringList(raw.checks, `${where}.checks`, {
        min: 1,
        max: MAX_LIST_ITEMS,
        maxChars: MAX_TEXT_CHARS,
      }),
      rollback: requiredString(raw.rollback, `${where}.rollback`, MAX_TEXT_CHARS),
    };
    if (raw.kind !== undefined) {
      if (raw.kind !== "mechanical" && raw.kind !== "exploratory") {
        throw new Error(`${where}.kind must be "mechanical" or "exploratory"`);
      }
      card.kind = raw.kind;
    }
    if (raw.files !== undefined) {
      card.files = parseCardFiles(raw.files, `${where}.files`);
    }
    seen.add(id);
    cards.push(card);
  }

  return { goal, cards };
}

function stripFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  return (fenced ? fenced[1] : trimmed).trim();
}

/** Strict parser: prose or partial JSON cannot become an accepted plan. */
export function parseStackPlan(text: string): StackPlan {
  const body = stripFence(text);
  if (!body.startsWith("{") || !body.endsWith("}")) {
    throw new Error("planner response must be one JSON object, optionally in one json fence");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (error) {
    throw new Error(`planner returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return validateStackPlan(raw);
}

/** Deterministic bytes: no timestamp, model or hash is embedded in the document. */
export function renderStackPlanMarkdown(plan: StackPlan): string {
  const lines = [`# PLAN: ${plan.goal}`, "", "## Goal", "", plan.goal, "", "## Cards", ""];
  for (const [index, card] of plan.cards.entries()) {
    lines.push(
      `### C${index + 1}. ${card.title}`,
      "",
      `- ID: \`${card.id}\``,
      ...(card.kind === undefined ? [] : [`- Тип: ${card.kind}`]),
      `- Зачем: ${card.why}`,
      `- Что: ${card.what}`,
      "- Как:",
      ...card.how.map((step, stepIndex) => `${stepIndex + 1}. ${step}`),
      `- Зависимости: ${card.dependsOn.length > 0 ? card.dependsOn.join(", ") : "нет"}`,
      `- Деградация: ${card.degradation}`,
      "- Как проверить:",
      ...card.checks.map((check) => `  - ${check}`),
      `- Откат: ${card.rollback}`,
      ...(card.files === undefined
        ? []
        : [`- Файлы: ${card.files.map((file) => `\`${file}\``).join(", ")}`]),
      "",
    );
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export function serializeStackPlan(plan: StackPlan): string {
  return `${JSON.stringify(plan, null, 2)}\n`;
}
