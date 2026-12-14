import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MAX_MISSION_BYTES = 65_536;

const HASH_RE = /^[0-9a-f]{64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface MissionBinding {
  id: string;
  schemaVersion: 1;
  contractVersion: number;
  hash: string;
}

export interface MissionApproval {
  schemaVersion: 1;
  contractVersion: number;
  hash: string;
  approvedAt: string;
}

export interface MissionAcceptanceItem {
  id: string;
  check: string;
  evidence: string;
  manual?: true;
}

export type MissionAssumptionStatus = "verified" | "unverified" | "risk";

export interface MissionAssumption {
  id: string;
  text: string;
  status: MissionAssumptionStatus;
  load_bearing: boolean;
  evidence: string | null;
}

export interface MissionBudgets {
  max_cost_usd: number;
  max_hours: number;
  max_attempts_per_task: number;
  max_tasks: number;
  max_waves: number;
}

export interface MissionDecisionRights {
  human: string[];
  agent: string[];
}

export interface MissionDeviationPolicy {
  D1: "continue_and_log";
  D2: "continue_and_log_and_recheck";
  D3: "checkpoint";
  D4: "stop";
}

export interface MissionWorkspace {
  allow: string[];
  deny: string[];
}

export interface MissionContract {
  schemaVersion: 1;
  id: string;
  title: string;
  goal: string;
  non_goals: string[];
  invariants: string[];
  acceptance: MissionAcceptanceItem[];
  assumptions: MissionAssumption[];
  budgets: MissionBudgets;
  decision_rights: MissionDecisionRights;
  deviation_policy: MissionDeviationPolicy;
  checkpoints: string[];
  protected_surfaces: string[];
  workspace: MissionWorkspace;
  open_questions?: string[];
}

export interface MissionGateInput {
  contract: MissionContract;
  hash: string;
  approval?: MissionApproval;
  binding?: MissionBinding;
  approve: boolean;
}

export type MissionGateResult =
  | {
      kind: "attached";
      binding: MissionBinding;
      writeApproval?: { contractVersion: number; hash: string };
    }
  | { kind: "waiting"; reason: "unapproved" | "mismatch"; binding: MissionBinding };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(source: string, field: string, message: string): never {
  throw new Error(`${source}: "${field}" ${message}`);
}

function assertExactKeys(
  source: string,
  prefix: string,
  value: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      fail(source, prefix ? `${prefix}.${key}` : key, "is not a known field");
    }
  }
  for (const key of required) {
    if (!(key in value)) {
      fail(source, prefix ? `${prefix}.${key}` : key, "is required");
    }
  }
}

function requiredNonEmptyString(
  source: string,
  field: string,
  value: unknown,
): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    fail(source, field, "must be a non-empty string");
  }
  return value as string;
}

function stringArray(
  source: string,
  field: string,
  value: unknown,
  opts: { nonEmptyArray?: boolean; nonEmptyItems?: boolean } = {},
): string[] {
  if (!Array.isArray(value)) {
    fail(source, field, "must be an array of strings");
  }
  const arr = value as unknown[];
  if (opts.nonEmptyArray && arr.length === 0) {
    fail(source, field, "must be a non-empty array");
  }
  const out: string[] = [];
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (
      typeof item !== "string" ||
      (opts.nonEmptyItems && item.trim().length === 0)
    ) {
      fail(source, `${field}[${i}]`, "must be a non-empty string");
    }
    out.push(item as string);
  }
  return out;
}

function isSafeMissionId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    SAFE_ID_RE.test(id) &&
    id !== "." &&
    id !== ".."
  );
}

/**
 * One-pass duplicate-key scanner over raw JSON text with a frame stack.
 * String tokens that are object keys are decoded via JSON.parse(token), so
 * escapes (`\"`, `\\`, `\uXXXX`) are handled correctly. On a syntactically
 * broken structure the scanner stops silently and JSON.parse reports the
 * final error; a duplicate found before the broken place throws its own
 * named error.
 */
function scanDuplicateKeys(text: string, source: string): void {
  interface Frame {
    kind: "object" | "array";
    keys: Set<string>;
    expectingKey: boolean;
  }
  const stack: Frame[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      // Find the end of the string token, honoring backslash escapes.
      let j = i + 1;
      let closed = false;
      while (j < text.length) {
        const c = text[j];
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === '"') {
          closed = true;
          break;
        }
        j++;
      }
      if (!closed) return; // broken: JSON.parse will report it
      const token = text.slice(i, j + 1);
      const top = stack[stack.length - 1];
      if (top && top.kind === "object" && top.expectingKey) {
        let key: unknown;
        try {
          key = JSON.parse(token);
        } catch {
          return; // broken escape etc.: JSON.parse will report it
        }
        if (typeof key !== "string") return;
        if (top.keys.has(key)) {
          throw new Error(`${source}: duplicate key "${key}"`);
        }
        top.keys.add(key);
        top.expectingKey = false;
      }
      i = j + 1;
      continue;
    }
    if (ch === "{") {
      stack.push({ kind: "object", keys: new Set(), expectingKey: true });
      i++;
      continue;
    }
    if (ch === "[") {
      stack.push({ kind: "array", keys: new Set(), expectingKey: false });
      i++;
      continue;
    }
    if (ch === "}") {
      const top = stack[stack.length - 1];
      if (top?.kind === "object") stack.pop();
      i++;
      continue;
    }
    if (ch === "]") {
      const top = stack[stack.length - 1];
      if (top?.kind === "array") stack.pop();
      i++;
      continue;
    }
    if (ch === ",") {
      const top = stack[stack.length - 1];
      if (top?.kind === "object") top.expectingKey = true;
      i++;
      continue;
    }
    if (ch === ":") {
      const top = stack[stack.length - 1];
      if (top?.kind === "object") top.expectingKey = false;
      i++;
      continue;
    }
    i++;
  }
}

const TOP_LEVEL_KEYS = [
  "schemaVersion",
  "id",
  "title",
  "goal",
  "non_goals",
  "invariants",
  "acceptance",
  "assumptions",
  "budgets",
  "decision_rights",
  "deviation_policy",
  "checkpoints",
  "protected_surfaces",
  "workspace",
  "open_questions",
] as const;

const REQUIRED_TOP_LEVEL = TOP_LEVEL_KEYS.filter((k) => k !== "open_questions");

const CHECKPOINT_ENUM = new Set([
  "after_recon",
  "after_options",
  "before_first_change",
  "milestone",
  "budget_50",
  "budget_80",
]);

const DEVIATION_POLICY: MissionDeviationPolicy = {
  D1: "continue_and_log",
  D2: "continue_and_log_and_recheck",
  D3: "checkpoint",
  D4: "stop",
};

const BUDGET_KEYS = [
  "max_cost_usd",
  "max_hours",
  "max_attempts_per_task",
  "max_tasks",
  "max_waves",
] as const;

function parseAcceptance(source: string, value: unknown): MissionAcceptanceItem[] {
  if (!Array.isArray(value) || value.length === 0) {
    fail(source, "acceptance", "must be a non-empty array");
  }
  const seen = new Set<string>();
  const out: MissionAcceptanceItem[] = [];
  (value as unknown[]).forEach((raw, index) => {
    const prefix = `acceptance[${index}]`;
    if (!isRecord(raw)) fail(source, prefix, "must be an object");
    const rec = raw as Record<string, unknown>;
    assertExactKeys(
      source,
      prefix,
      rec,
      ["id", "check", "evidence", "manual"],
      ["id", "check", "evidence"],
    );
    const id = requiredNonEmptyString(source, `${prefix}.id`, rec.id);
    if (seen.has(id)) fail(source, `${prefix}.id`, `duplicate id "${id}"`);
    seen.add(id);
    const check = requiredNonEmptyString(source, `${prefix}.check`, rec.check);
    const evidence = requiredNonEmptyString(
      source,
      `${prefix}.evidence`,
      rec.evidence,
    );
    let manual: true | undefined;
    if ("manual" in rec) {
      if (rec.manual !== true) {
        fail(source, `${prefix}.manual`, "must be true when present");
      }
      manual = true;
    }
    out.push({ id, check, evidence, ...(manual ? { manual } : {}) });
  });
  return out;
}

function parseAssumptions(source: string, value: unknown): MissionAssumption[] {
  if (!Array.isArray(value)) {
    fail(source, "assumptions", "must be an array");
  }
  const seen = new Set<string>();
  const out: MissionAssumption[] = [];
  (value as unknown[]).forEach((raw, index) => {
    const prefix = `assumptions[${index}]`;
    if (!isRecord(raw)) fail(source, prefix, "must be an object");
    const rec = raw as Record<string, unknown>;
    assertExactKeys(
      source,
      prefix,
      rec,
      ["id", "text", "status", "load_bearing", "evidence"],
      ["id", "text", "status", "load_bearing", "evidence"],
    );
    const id = requiredNonEmptyString(source, `${prefix}.id`, rec.id);
    if (seen.has(id)) fail(source, `${prefix}.id`, `duplicate id "${id}"`);
    seen.add(id);
    const text = requiredNonEmptyString(source, `${prefix}.text`, rec.text);
    if (
      rec.status !== "verified" &&
      rec.status !== "unverified" &&
      rec.status !== "risk"
    ) {
      fail(
        source,
        `${prefix}.status`,
        'must be "verified", "unverified" or "risk"',
      );
    }
    const status = rec.status as MissionAssumptionStatus;
    if (typeof rec.load_bearing !== "boolean") {
      fail(source, `${prefix}.load_bearing`, "must be a boolean");
    }
    let evidence: string | null;
    if (status === "verified") {
      evidence = requiredNonEmptyString(
        source,
        `${prefix}.evidence`,
        rec.evidence,
      );
    } else if (rec.evidence === null || typeof rec.evidence === "string") {
      evidence = rec.evidence as string | null;
    } else {
      fail(source, `${prefix}.evidence`, "must be a string or null");
    }
    out.push({
      id,
      text,
      status,
      load_bearing: rec.load_bearing as boolean,
      evidence: evidence as string | null,
    });
  });
  return out;
}

function parseBudgets(source: string, value: unknown): MissionBudgets {
  if (!isRecord(value)) fail(source, "budgets", "must be an object");
  const rec = value as Record<string, unknown>;
  assertExactKeys(source, "budgets", rec, BUDGET_KEYS, BUDGET_KEYS);
  const budgets = {} as Record<string, number>;
  for (const key of BUDGET_KEYS) {
    const raw = rec[key];
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
      fail(source, `budgets.${key}`, "must be a finite number >= 0");
    }
    budgets[key] = raw as number;
  }
  for (const key of ["max_attempts_per_task", "max_tasks", "max_waves"] as const) {
    const raw = budgets[key] as number;
    if (!Number.isInteger(raw) || raw < 1) {
      fail(source, `budgets.${key}`, "must be an integer >= 1");
    }
  }
  return budgets as unknown as MissionBudgets;
}

function parseDecisionRights(
  source: string,
  value: unknown,
): MissionDecisionRights {
  if (!isRecord(value)) fail(source, "decision_rights", "must be an object");
  const rec = value as Record<string, unknown>;
  assertExactKeys(
    source,
    "decision_rights",
    rec,
    ["human", "agent"],
    ["human", "agent"],
  );
  return {
    human: stringArray(source, "decision_rights.human", rec.human),
    agent: stringArray(source, "decision_rights.agent", rec.agent),
  };
}

function parseDeviationPolicy(
  source: string,
  value: unknown,
): MissionDeviationPolicy {
  if (!isRecord(value)) fail(source, "deviation_policy", "must be an object");
  const rec = value as Record<string, unknown>;
  assertExactKeys(
    source,
    "deviation_policy",
    rec,
    ["D1", "D2", "D3", "D4"],
    ["D1", "D2", "D3", "D4"],
  );
  for (const key of ["D1", "D2", "D3", "D4"] as const) {
    if (rec[key] !== DEVIATION_POLICY[key]) {
      fail(source, `deviation_policy.${key}`, `must be "${DEVIATION_POLICY[key]}"`);
    }
  }
  return { ...DEVIATION_POLICY };
}

function parseCheckpoints(source: string, value: unknown): string[] {
  const arr = stringArray(source, "checkpoints", value, { nonEmptyArray: true });
  const seen = new Set<string>();
  arr.forEach((item, index) => {
    if (!CHECKPOINT_ENUM.has(item)) {
      fail(source, `checkpoints[${index}]`, `unknown checkpoint "${item}"`);
    }
    if (seen.has(item)) {
      fail(source, `checkpoints[${index}]`, `duplicate checkpoint "${item}"`);
    }
    seen.add(item);
  });
  return arr;
}

function parseWorkspace(source: string, value: unknown): MissionWorkspace {
  if (!isRecord(value)) fail(source, "workspace", "must be an object");
  const rec = value as Record<string, unknown>;
  assertExactKeys(source, "workspace", rec, ["allow", "deny"], ["allow"]);
  const allow = stringArray(source, "workspace.allow", rec.allow, {
    nonEmptyArray: true,
    nonEmptyItems: true,
  });
  const deny =
    rec.deny === undefined
      ? []
      : stringArray(source, "workspace.deny", rec.deny);
  return { allow, deny };
}

function validateMissionContract(
  source: string,
  raw: unknown,
): MissionContract {
  if (!isRecord(raw)) {
    throw new Error(`${source}: expected a JSON object`);
  }
  assertExactKeys(source, "", raw, TOP_LEVEL_KEYS, REQUIRED_TOP_LEVEL);

  if (raw.schemaVersion !== 1) {
    fail(source, "schemaVersion", "must be 1");
  }
  const id = raw.id;
  if (!isSafeMissionId(id)) {
    fail(
      source,
      "id",
      "must be a non-empty safe path segment matching /^[A-Za-z0-9][A-Za-z0-9._-]*$/",
    );
  }
  const title = requiredNonEmptyString(source, "title", raw.title);
  const goal = requiredNonEmptyString(source, "goal", raw.goal);
  const non_goals = stringArray(source, "non_goals", raw.non_goals);
  const invariants = stringArray(source, "invariants", raw.invariants, {
    nonEmptyArray: true,
    nonEmptyItems: true,
  });
  const acceptance = parseAcceptance(source, raw.acceptance);
  const assumptions = parseAssumptions(source, raw.assumptions);
  const budgets = parseBudgets(source, raw.budgets);
  const decision_rights = parseDecisionRights(source, raw.decision_rights);
  const deviation_policy = parseDeviationPolicy(source, raw.deviation_policy);
  const checkpoints = parseCheckpoints(source, raw.checkpoints);
  const protected_surfaces = stringArray(
    source,
    "protected_surfaces",
    raw.protected_surfaces,
    { nonEmptyArray: true, nonEmptyItems: true },
  );
  const workspace = parseWorkspace(source, raw.workspace);
  const open_questions =
    raw.open_questions === undefined
      ? undefined
      : stringArray(source, "open_questions", raw.open_questions);

  return {
    schemaVersion: 1,
    id: id as string,
    title,
    goal,
    non_goals,
    invariants,
    acceptance,
    assumptions,
    budgets,
    decision_rights,
    deviation_policy,
    checkpoints,
    protected_surfaces,
    workspace,
    ...(open_questions !== undefined ? { open_questions } : {}),
  };
}

export function parseMissionBytes(
  bytes: Buffer,
  sourceName: string,
): { contract: MissionContract; hash: string } {
  if (bytes.length > MAX_MISSION_BYTES) {
    throw new Error(
      `${sourceName}: mission size ${bytes.length} exceeds limit ${MAX_MISSION_BYTES} bytes`,
    );
  }
  const text = bytes.toString("utf-8");
  scanDuplicateKeys(text, sourceName);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${sourceName}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const contract = validateMissionContract(sourceName, raw);
  const hash = crypto.createHash("sha256").update(bytes).digest("hex");
  return { contract, hash };
}

export function loadMissionContract(filePath: string): {
  contract: MissionContract;
  hash: string;
} {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    throw new Error(
      `${filePath}: mission file is not readable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (stat.size > MAX_MISSION_BYTES) {
    throw new Error(
      `${filePath}: mission size ${stat.size} exceeds limit ${MAX_MISSION_BYTES} bytes`,
    );
  }
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (error) {
    throw new Error(
      `${filePath}: mission file is not readable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return parseMissionBytes(bytes, filePath);
}

export function parseMissionBinding(
  value: unknown,
  sourceName: string,
): MissionBinding {
  if (!isRecord(value)) {
    throw new Error(`${sourceName}: "mission" must be an object`);
  }
  const rec = value as Record<string, unknown>;
  assertExactKeys(
    sourceName,
    "mission",
    rec,
    ["id", "schemaVersion", "contractVersion", "hash"],
    ["id", "schemaVersion", "contractVersion", "hash"],
  );
  if (!isSafeMissionId(rec.id)) {
    fail(
      sourceName,
      "mission.id",
      "must be a safe path segment matching /^[A-Za-z0-9][A-Za-z0-9._-]*$/",
    );
  }
  if (rec.schemaVersion !== 1) {
    fail(sourceName, "mission.schemaVersion", "must be 1");
  }
  if (
    typeof rec.contractVersion !== "number" ||
    !Number.isSafeInteger(rec.contractVersion) ||
    rec.contractVersion < 0
  ) {
    fail(
      sourceName,
      "mission.contractVersion",
      "must be a safe integer >= 0",
    );
  }
  if (typeof rec.hash !== "string" || !HASH_RE.test(rec.hash)) {
    fail(sourceName, "mission.hash", "must be 64 lowercase hex characters");
  }
  return {
    id: rec.id as string,
    schemaVersion: 1,
    contractVersion: rec.contractVersion as number,
    hash: rec.hash as string,
  };
}

export function approvalPathFor(missionPath: string): string {
  return path.join(path.dirname(missionPath), "mission.approval.json");
}

function parseApprovalValue(value: unknown): MissionApproval | undefined {
  if (!isRecord(value)) return undefined;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec);
  const expected = ["schemaVersion", "contractVersion", "hash", "approvedAt"];
  if (
    keys.length !== expected.length ||
    !expected.every((k) => k in rec)
  ) {
    return undefined;
  }
  if (rec.schemaVersion !== 1) return undefined;
  if (
    typeof rec.contractVersion !== "number" ||
    !Number.isSafeInteger(rec.contractVersion) ||
    rec.contractVersion < 1
  ) {
    return undefined;
  }
  if (typeof rec.hash !== "string" || !HASH_RE.test(rec.hash)) return undefined;
  if (
    typeof rec.approvedAt !== "string" ||
    rec.approvedAt.trim().length === 0 ||
    Number.isNaN(new Date(rec.approvedAt).getTime())
  ) {
    return undefined;
  }
  return {
    schemaVersion: 1,
    contractVersion: rec.contractVersion as number,
    hash: rec.hash as string,
    approvedAt: rec.approvedAt as string,
  };
}

export function readApprovalFile(filePath: string): MissionApproval | undefined {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size > MAX_MISSION_BYTES) return undefined;
    const bytes = fs.readFileSync(filePath);
    if (bytes.length > MAX_MISSION_BYTES) return undefined;
    const text = bytes.toString("utf-8");
    scanDuplicateKeys(text, filePath);
    const raw: unknown = JSON.parse(text);
    return parseApprovalValue(raw);
  } catch {
    return undefined;
  }
}

export function writeApprovalFile(
  filePath: string,
  approval: { contractVersion: number; hash: string },
): void {
  if (
    typeof approval.contractVersion !== "number" ||
    !Number.isSafeInteger(approval.contractVersion) ||
    approval.contractVersion < 1
  ) {
    throw new Error(
      `${filePath}: "contractVersion" must be a safe integer >= 1`,
    );
  }
  if (typeof approval.hash !== "string" || !HASH_RE.test(approval.hash)) {
    throw new Error(`${filePath}: "hash" must be 64 lowercase hex characters`);
  }
  const record: MissionApproval = {
    schemaVersion: 1,
    contractVersion: approval.contractVersion,
    hash: approval.hash,
    approvedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf-8");
  fs.renameSync(tmp, filePath);
}

function makeBinding(
  contract: MissionContract,
  contractVersion: number,
  hash: string,
): MissionBinding {
  return { id: contract.id, schemaVersion: 1, contractVersion, hash };
}

export function evaluateMissionGate(input: MissionGateInput): MissionGateResult {
  const { contract, hash, approval, binding, approve } = input;
  const Vb = binding?.contractVersion ?? 0;
  const Hb = binding?.hash;
  const Va = approval?.contractVersion;
  const Ha = approval?.hash;
  const H = hash;

  const freshBinding = (): MissionBinding =>
    binding ? { ...binding } : makeBinding(contract, 0, H);

  // A different mission id is never silently re-bound: mismatch, no write.
  if (binding && binding.id !== contract.id) {
    return { kind: "waiting", reason: "mismatch", binding: { ...binding } };
  }

  const attachedNoFlag =
    approval !== undefined &&
    binding !== undefined &&
    Va === Vb &&
    Ha === H &&
    Hb === H;

  if (!approve) {
    if (attachedNoFlag) {
      return { kind: "attached", binding: makeBinding(contract, Vb, H) };
    }
    const mismatch =
      (Hb !== undefined && Hb !== H) || (Ha !== undefined && Ha !== H);
    return {
      kind: "waiting",
      reason: mismatch ? "mismatch" : "unapproved",
      binding: freshBinding(),
    };
  }

  // Rule 1a: idempotent repeat of the flag on an unchanged, agreed triple.
  if (approval && Va === Vb && Ha === H && Hb === H) {
    return { kind: "attached", binding: makeBinding(contract, Va, H) };
  }
  // Rule 1b: crash window — approval for the new body already written with
  // Va = Vb + 1, binding has not caught up yet. Adopt Va, do not rewrite.
  if (approval && Va === Vb + 1 && Ha === H && (Hb === undefined || Hb !== H)) {
    return { kind: "attached", binding: makeBinding(contract, Va, H) };
  }
  // Rule 2: body unchanged vs binding, approval missing/invalid/wrong version
  // (except 1a/1b) — reissue at Vb without increment or downgrade.
  if (binding && Hb === H && Vb >= 1) {
    return {
      kind: "attached",
      binding: makeBinding(contract, Vb, H),
      writeApproval: { contractVersion: Vb, hash: H },
    };
  }
  // Rule 3: new body (or fresh run) — Vb + 1, Va ignored entirely.
  const version = Vb + 1;
  return {
    kind: "attached",
    binding: makeBinding(contract, version, H),
    writeApproval: { contractVersion: version, hash: H },
  };
}

export function findLoadBearingBlockers(contract: MissionContract): string[] {
  return contract.assumptions
    .filter((a) => a.load_bearing && a.status === "unverified")
    .map((a) => a.id);
}

export function resolveMissionPath(
  projectDir: string,
  opts: { cliPath?: string; configMission?: string; bindingId?: string },
): string {
  const chosen = opts.cliPath || opts.configMission;
  if (chosen) {
    return path.isAbsolute(chosen) ? chosen : path.resolve(projectDir, chosen);
  }
  if (opts.bindingId !== undefined) {
    if (!isSafeMissionId(opts.bindingId)) {
      throw new Error(
        `resolveMissionPath: "bindingId" ${JSON.stringify(opts.bindingId)} must be a safe path segment`,
      );
    }
    return path.join(
      projectDir,
      ".deus",
      "missions",
      opts.bindingId,
      "mission.json",
    );
  }
  throw new Error(
    'resolveMissionPath: no mission path given ("cliPath", "configMission" and "bindingId" are all absent)',
  );
}
