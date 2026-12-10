import { createHash } from "node:crypto";

import { FanoutInputError } from "./config.ts";
import { formatVerdict, parseVerdict, type FindingSeverity, type Verdict, type VerdictDefect, type VerdictFinding, type VerdictName } from "./verdict.ts";

/** Checkpoint errors that make a half-written fan-out manifest unresumable. */
export class FanoutCheckpointError extends Error {
  readonly code = "invalid_checkpoint" as const;

  constructor(message: string) {
    super(message);
    this.name = "FanoutCheckpointError";
  }
}

/** One read-only node of a fan-out phase: its ordinal and assigned pool slice. */
export interface FanoutNodePlan {
  index: number;
  focus: string[];
}

/** Lifecycle of one node slot; `done` means the session reached a terminal state. */
export type FanoutNodeState = "pending" | "inflight" | "done";

export interface FanoutManifestNode {
  index: number;
  /** Step id of the node slot, e.g. `plan-review-g1-node-0`. */
  stepId: string;
  focus: string[];
  state: FanoutNodeState;
}

export interface FanoutHashes {
  spec: string;
  plan: string;
}

export interface FanoutManifestAggregate {
  verdict: Verdict;
  aggregateHash: string;
}

/** Checkpoint of one active fan-out phase (SPEC §4.10). */
export interface FanoutManifest {
  /** Entry number of this fan-out phase; never changes during a resume. */
  generation: number;
  phase: "plan_review" | "verifying";
  /** Card id for verify; absent for plan_review. */
  card?: string;
  n: number;
  partition: FanoutPartition;
  seed: number;
  pool: string[];
  nodes: FanoutManifestNode[];
  status: "planned" | "running" | "aggregated";
  hashBefore: FanoutHashes;
  fingerprintBefore: string;
  aggregate?: FanoutManifestAggregate;
  hashAfter?: FanoutHashes;
  fingerprintAfter?: string;
  coverage?: CoverageGap[];
}

/** One node row retained in `lastFanout` after a phase leaves the checkpoint. */
export interface FanoutSummaryNode {
  index: number;
  focus: string[];
  status: "succeeded" | "failed";
  verdict?: VerdictName;
  defect?: VerdictDefect;
  cost?: number;
  costKnown?: boolean;
  model?: string;
  sessionID?: string;
}

/** Compact completed-phase summary used to render `run.md` after cleanup. */
export interface FanoutSummary {
  phase: "plan_review" | "verifying";
  card?: string;
  generation: number;
  n: number;
  partition: FanoutPartition;
  seed: number;
  aggregate: Verdict;
  aggregateHash: string;
  nodes: FanoutSummaryNode[];
  hashBefore: FanoutHashes;
  hashAfter: FanoutHashes;
  fingerprintBefore: string;
  fingerprintAfter: string;
  coverage: CoverageGap[];
}

function invalidFanout(message: string): FanoutInputError {
  return new FanoutInputError("invalid_input", message);
}

function checkpointError(message: string): FanoutCheckpointError {
  return new FanoutCheckpointError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHash(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function requireHash(value: unknown, where: string): string {
  if (!isHash(value)) throw checkpointError(`${where} must be a SHA-256 hex string`);
  return value;
}

function requireString(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw checkpointError(`${where} must be a non-empty string`);
  }
  return value;
}

function requireInteger(value: unknown, where: string, min: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw checkpointError(`${where} must be an integer >= ${min}`);
  }
  return value;
}

function requireStringArray(value: unknown, where: string, allowEmpty: boolean): string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    throw checkpointError(`${where} must be an array of strings`);
  }
  return value.map((item, index) => requireString(item, `${where}[${index}]`));
}

function requireVerdict(value: unknown, where: string): Verdict {
  try {
    return parseVerdict(JSON.stringify(value));
  } catch (error) {
    throw checkpointError(`${where} is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function requireHashes(value: unknown, where: string): FanoutHashes {
  if (!isRecord(value)) throw checkpointError(`${where} must be an object`);
  return {
    spec: requireHash(value.spec, `${where}.spec`),
    plan: requireHash(value.plan, `${where}.plan`),
  };
}

function requireCoverage(value: unknown, where: string): CoverageGap[] {
  if (!Array.isArray(value)) throw checkpointError(`${where} must be an array`);
  return value.map((item, index) => {
    if (!isRecord(item)) throw checkpointError(`${where}[${index}] must be an object`);
    return {
      area: requireString(item.area, `${where}[${index}].area`),
      node: requireInteger(item.node, `${where}[${index}].node`, -1),
      reason: requireString(item.reason, `${where}[${index}].reason`),
    };
  });
}

function requirePhase(value: unknown, where: string): "plan_review" | "verifying" {
  if (value !== "plan_review" && value !== "verifying") {
    throw checkpointError(`${where} must be "plan_review" or "verifying"`);
  }
  return value;
}

function requirePartition(value: unknown, where: string): FanoutPartition {
  if (value !== "area" && value !== "angle") {
    throw checkpointError(`${where} must be "area" or "angle"`);
  }
  return value;
}

/** Structural validation of an active manifest; fails closed on any unknown shape. */
export function assertFanoutManifest(
  value: unknown,
  expectedPhase?: string,
): asserts value is FanoutManifest {
  if (!isRecord(value)) throw checkpointError("fanout manifest must be an object");
  const generation = requireInteger(value.generation, "fanout manifest.generation", 0);
  const phase = requirePhase(value.phase, "fanout manifest.phase");
  if (expectedPhase !== undefined && phase !== expectedPhase) {
    throw checkpointError(`fanout manifest belongs to phase "${phase}", not "${expectedPhase}"`);
  }
  if (value.card !== undefined) requireString(value.card, "fanout manifest.card");
  const n = requireInteger(value.n, "fanout manifest.n", 1);
  const partition = requirePartition(value.partition, "fanout manifest.partition");
  const seed = requireInteger(value.seed, "fanout manifest.seed", 0);
  const pool = requireStringArray(value.pool, "fanout manifest.pool", false);
  if (n > pool.length) throw checkpointError("fanout manifest.n exceeds its pool");
  if (!Array.isArray(value.nodes) || value.nodes.length !== n) {
    throw checkpointError("fanout manifest.nodes must contain exactly n nodes");
  }
  value.nodes.forEach((node, position) => {
    const where = `fanout manifest.nodes[${position}]`;
    if (!isRecord(node)) throw checkpointError(`${where} must be an object`);
    const index = requireInteger(node.index, `${where}.index`, 0);
    if (index !== position) throw checkpointError(`${where}.index must equal ${position}`);
    requireString(node.stepId, `${where}.stepId`);
    requireStringArray(node.focus, `${where}.focus`, false);
    if (node.state !== "pending" && node.state !== "inflight" && node.state !== "done") {
      throw checkpointError(`${where}.state is invalid`);
    }
  });
  if (value.status !== "planned" && value.status !== "running" && value.status !== "aggregated") {
    throw checkpointError("fanout manifest.status is invalid");
  }
  requireHashes(value.hashBefore, "fanout manifest.hashBefore");
  requireString(value.fingerprintBefore, "fanout manifest.fingerprintBefore");
  if (value.status === "aggregated") {
    if (!isRecord(value.aggregate)) throw checkpointError("fanout manifest.aggregate is missing");
    requireVerdict(value.aggregate.verdict, "fanout manifest.aggregate.verdict");
    requireHash(value.aggregate.aggregateHash, "fanout manifest.aggregate.aggregateHash");
    requireHashes(value.hashAfter, "fanout manifest.hashAfter");
    requireString(value.fingerprintAfter, "fanout manifest.fingerprintAfter");
    requireCoverage(value.coverage, "fanout manifest.coverage");
  }
  // Keep the parsed values referenced so a future refactor cannot silently drop them.
  void generation;
}

function requireSummary(value: unknown, where: string): FanoutSummary {
  if (!isRecord(value)) throw checkpointError(`${where} must be an object`);
  const phase = requirePhase(value.phase, `${where}.phase`);
  if (value.card !== undefined) requireString(value.card, `${where}.card`);
  const generation = requireInteger(value.generation, `${where}.generation`, 1);
  const n = requireInteger(value.n, `${where}.n`, 1);
  const partition = requirePartition(value.partition, `${where}.partition`);
  const seed = requireInteger(value.seed, `${where}.seed`, 0);
  const aggregate = requireVerdict(value.aggregate, `${where}.aggregate`);
  const aggregateHash = requireHash(value.aggregateHash, `${where}.aggregateHash`);
  if (!Array.isArray(value.nodes) || value.nodes.length !== n) {
    throw checkpointError(`${where}.nodes must contain exactly n nodes`);
  }
  const nodes = value.nodes.map((node, position) => {
    const nodeWhere = `${where}.nodes[${position}]`;
    if (!isRecord(node)) throw checkpointError(`${nodeWhere} must be an object`);
    const index = requireInteger(node.index, `${nodeWhere}.index`, 0);
    if (index !== position) throw checkpointError(`${nodeWhere}.index must equal ${position}`);
    if (node.status !== "succeeded" && node.status !== "failed") {
      throw checkpointError(`${nodeWhere}.status is invalid`);
    }
    const summary: FanoutSummaryNode = {
      index,
      focus: requireStringArray(node.focus, `${nodeWhere}.focus`, false),
      status: node.status,
    };
    if (node.verdict !== undefined) summary.verdict = requireVerdictName(node.verdict, `${nodeWhere}.verdict`);
    if (node.defect !== undefined) summary.defect = requireDefect(node.defect, `${nodeWhere}.defect`);
    if (node.cost !== undefined) {
      if (typeof node.cost !== "number" || !Number.isFinite(node.cost) || node.cost < 0) {
        throw checkpointError(`${nodeWhere}.cost is invalid`);
      }
      summary.cost = node.cost;
    }
    if (node.costKnown !== undefined) {
      if (typeof node.costKnown !== "boolean") throw checkpointError(`${nodeWhere}.costKnown is invalid`);
      summary.costKnown = node.costKnown;
    }
    if (node.model !== undefined) summary.model = requireString(node.model, `${nodeWhere}.model`);
    if (node.sessionID !== undefined) summary.sessionID = requireString(node.sessionID, `${nodeWhere}.sessionID`);
    return summary;
  });
  return {
    phase,
    ...(value.card !== undefined ? { card: value.card as string } : {}),
    generation,
    n,
    partition,
    seed,
    aggregate,
    aggregateHash,
    nodes,
    hashBefore: requireHashes(value.hashBefore, `${where}.hashBefore`),
    hashAfter: requireHashes(value.hashAfter, `${where}.hashAfter`),
    fingerprintBefore: requireString(value.fingerprintBefore, `${where}.fingerprintBefore`),
    fingerprintAfter: requireString(value.fingerprintAfter, `${where}.fingerprintAfter`),
    coverage: requireCoverage(value.coverage, `${where}.coverage`),
  };
}

function requireVerdictName(value: unknown, where: string): VerdictName {
  if (value !== "pass" && value !== "changes_requested" && value !== "blocked") {
    throw checkpointError(`${where} is invalid`);
  }
  return value;
}

function requireDefect(value: unknown, where: string): VerdictDefect {
  if (value !== "code" && value !== "plan" && value !== "spec" && value !== "environment" && value !== "none") {
    throw checkpointError(`${where} is invalid`);
  }
  return value;
}

/** Structural validation of all completed-phase summaries. */
export function assertFanoutSummaries(value: unknown): asserts value is FanoutSummary[] {
  if (!Array.isArray(value)) throw checkpointError("fanout lastFanout must be an array");
  const seen = new Set<string>();
  value.forEach((item, index) => {
    const summary = requireSummary(item, `fanout lastFanout[${index}]`);
    const key = `${summary.phase}\u0000${summary.card ?? ""}`;
    if (seen.has(key)) throw checkpointError(`fanout lastFanout has a duplicate entry for ${summary.phase}`);
    seen.add(key);
  });
}

/**
 * Deterministic layout of `n` nodes over an ordered pool (SPEC §4.2): rotate the
 * pool by `seed mod len(pool)`, then split it into `n` contiguous slices using
 * floor boundaries. Each pool item lands in exactly one node; slice sizes differ
 * by at most one. `seed` only rotates assignment, never the model/sampling.
 */
export function planFanout(
  pool: readonly string[],
  n: number,
  seed: number,
): FanoutNodePlan[] {
  const len = pool.length;
  if (len === 0) {
    throw invalidFanout("fanout pool must not be empty");
  }
  if (!Number.isInteger(n) || n < 1) {
    throw invalidFanout(`fanout n must be an integer >= 1, got ${String(n)}`);
  }
  if (n > len) {
    throw invalidFanout(
      `fanout n (${n}) must not exceed the pool size (${len})`,
    );
  }
  if (!Number.isInteger(seed) || seed < 0) {
    throw invalidFanout(
      `fanout seed must be an integer >= 0, got ${String(seed)}`,
    );
  }

  const shift = seed % len;
  const rotated = [...pool.slice(shift), ...pool.slice(0, shift)];

  const nodes: FanoutNodePlan[] = [];
  for (let index = 0; index < n; index += 1) {
    const start = Math.floor((index * len) / n);
    const end = Math.floor(((index + 1) * len) / n);
    nodes.push({ index, focus: rotated.slice(start, end) });
  }
  return nodes;
}

/** Assignment strategy of a fan-out phase; the pool meaning depends on it. */
export type FanoutPartition = "area" | "angle";

/** A node that produced a validated verdict for its slice of the pool. */
export interface FanoutSucceededNode {
  readonly kind: "succeeded";
  readonly index: number;
  readonly focus: readonly string[];
  readonly verdict: Verdict;
}

/** A node whose execution failed (crash, timeout, invalid output). */
export interface FanoutFailedNode {
  readonly kind: "failed";
  readonly index: number;
  readonly focus: readonly string[];
  readonly error: string;
}

/** A node that was interrupted before producing a verdict. */
export interface FanoutInterruptedNode {
  readonly kind: "interrupted";
  readonly index: number;
  readonly focus: readonly string[];
}

export type FanoutNodeOutcome =
  | FanoutSucceededNode
  | FanoutFailedNode
  | FanoutInterruptedNode;

/** Everything the aggregate decision needs; no I/O happens inside. */
export interface FanoutAggregateRequest {
  /** Phase label, carried for the caller; the decision never branches on it. */
  readonly phase: string;
  readonly partition: FanoutPartition;
  /** Areas or angles the phase must cover. */
  readonly pool: readonly string[];
  readonly nodes: readonly FanoutNodeOutcome[];
}

/** One pool entry that no `pass`/`changes_requested` node covered. */
export interface CoverageGap {
  readonly area: string;
  /** Index of the responsible node, or -1 when none is responsible. */
  readonly node: number;
  readonly reason: string;
}

export interface FanoutAggregateDecision {
  readonly kind: "aggregate";
  readonly name: VerdictName;
  readonly defect: VerdictDefect;
  readonly uncovered: CoverageGap[];
  readonly normalization?: string;
}

export interface FanoutPhaseFailedDecision {
  readonly kind: "failed";
  readonly error: string;
}

export type FanoutDecision = FanoutAggregateDecision | FanoutPhaseFailedDecision;

/** Aggregate artifact: the validated verdict plus its human rendering. */
export interface FanoutArtifact { readonly verdict: Verdict; readonly rendered: string; readonly uncovered: CoverageGap[]; readonly normalization?: string; readonly aggregateHash: string; }
/** Canonical compact JSON (`text`) plus its SHA-256 (`aggregateHash`). */
export interface FanoutAggregateResult { readonly kind: "verdict"; readonly verdict: Verdict; readonly text: string; readonly artifact: FanoutArtifact; readonly aggregateHash: string; }

export type FanoutAggregateOutcome = FanoutAggregateResult | FanoutPhaseFailedDecision;

const DEFECT_STRENGTH: Record<VerdictDefect, number> = {
  none: 0,
  code: 1,
  plan: 2,
  environment: 3,
  spec: 4,
};

const PLAN_NORMALIZATION =
  "fanout: aggregate defect plan normalized to code (blocked cannot carry plan)";

function isBlockedEnvironment(node: FanoutNodeOutcome): boolean {
  return (
    node.kind === "succeeded" &&
    node.verdict.verdict === "blocked" &&
    node.verdict.defect === "environment"
  );
}

function coverageGaps(
  partition: FanoutPartition,
  pool: readonly string[],
  nodes: readonly FanoutNodeOutcome[],
): CoverageGap[] {
  const gaps: CoverageGap[] = [];

  if (partition === "area") {
    for (const area of pool) {
      const holders = nodes.filter((node) => node.focus.includes(area));
      if (holders.length === 0) {
        gaps.push({ area, node: -1, reason: "not assigned to any node" });
      } else if (holders.length > 1) {
        gaps.push({ area, node: -1, reason: "assigned to more than one node" });
      } else if (isBlockedEnvironment(holders[0])) {
        gaps.push({
          area,
          node: holders[0].index,
          reason: "node returned blocked(environment)",
        });
      }
    }
  } else {
    const assigned = new Set<string>();
    for (const node of nodes) {
      for (const angle of node.focus) assigned.add(angle);
    }
    for (const angle of pool) {
      if (!assigned.has(angle)) {
        gaps.push({ area: angle, node: -1, reason: "not assigned to any node" });
      }
    }
    for (const node of nodes) {
      if (!isBlockedEnvironment(node)) continue;
      for (const angle of node.focus) {
        gaps.push({
          area: angle,
          node: node.index,
          reason: "node returned blocked(environment)",
        });
      }
    }
  }

  // SPEC §4.6: synthetic evidence lists areas in layout order, not alphabetically.
  // The layout is the node focus slices in node order, followed by any pool entry
  // that no node received; both are deterministic, so the sort is stable.
  const layoutPosition = new Map<string, number>();
  for (const node of nodes) {
    for (const item of node.focus) {
      if (!layoutPosition.has(item)) layoutPosition.set(item, layoutPosition.size);
    }
  }
  for (const item of pool) {
    if (!layoutPosition.has(item)) layoutPosition.set(item, layoutPosition.size);
  }
  const seen = new Set<string>();
  const unique: CoverageGap[] = [];
  for (const gap of gaps) {
    const key = `${gap.area}\u0000${gap.node}\u0000${gap.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(gap);
  }
  const fallback = layoutPosition.size;
  return unique
    .map((gap, position) => ({ gap, position, layout: layoutPosition.get(gap.area) ?? fallback }))
    .sort((a, b) => a.layout - b.layout || a.position - b.position)
    .map((entry) => entry.gap);
}

/**
 * Pure fan-in decision (SPEC §4.4–4.6): collapses node outcomes into a phase
 * failure or an aggregate verdict plus the uncovered pool entries. It never
 * builds findings/evidence/text (C4 does) and never reads I/O.
 */
export function decideFanoutAggregate(
  request: FanoutAggregateRequest,
): FanoutDecision {
  const nodes = [...request.nodes].sort((a, b) => a.index - b.index);

  for (const node of nodes) {
    if (node.kind === "failed") {
      return { kind: "failed", error: node.error };
    }
    if (node.kind === "interrupted") {
      return { kind: "failed", error: `fanout node ${node.index} was interrupted` };
    }
  }

  const uncovered = coverageGaps(request.partition, request.pool, nodes);
  const verdicts = nodes.filter(
    (node): node is FanoutSucceededNode => node.kind === "succeeded",
  );
  const anyBlocked = verdicts.some((node) => node.verdict.verdict === "blocked");
  const anyChanges = verdicts.some(
    (node) => node.verdict.verdict === "changes_requested",
  );

  if (!anyBlocked && uncovered.length === 0 && !anyChanges) {
    return { kind: "aggregate", name: "pass", defect: "none", uncovered };
  }

  if (!anyBlocked && uncovered.length === 0) {
    let defect: VerdictDefect = "none";
    for (const node of verdicts) {
      if (node.verdict.verdict !== "changes_requested") continue;
      if (DEFECT_STRENGTH[node.verdict.defect] > DEFECT_STRENGTH[defect]) {
        defect = node.verdict.defect;
      }
    }
    if (defect === "none" || defect === "environment") defect = "code";
    return {
      kind: "aggregate",
      name: "changes_requested",
      defect,
      uncovered,
    };
  }

  let defect: VerdictDefect = "none";
  for (const node of verdicts) {
    if (node.verdict.verdict === "pass") continue;
    if (DEFECT_STRENGTH[node.verdict.defect] > DEFECT_STRENGTH[defect]) {
      defect = node.verdict.defect;
    }
  }
  if (
    uncovered.length > 0 &&
    DEFECT_STRENGTH.environment > DEFECT_STRENGTH[defect]
  ) {
    defect = "environment";
  }
  if (defect === "none") defect = "environment";

  if (defect === "plan") {
    return {
      kind: "aggregate",
      name: "blocked",
      defect: "code",
      uncovered,
      normalization: PLAN_NORMALIZATION,
    };
  }
  return { kind: "aggregate", name: "blocked", defect, uncovered };
}

type FindingCandidate = { finding: VerdictFinding; node: FanoutSucceededNode };
const SEVERITY_RANK: Record<FindingSeverity, number> = { critical: 0, major: 1, minor: 2, info: 3 };
/** Severity, then node defect precedence, then smaller node index wins. */
function strongerFinding(a: FindingCandidate, b: FindingCandidate): boolean {
  const severity = SEVERITY_RANK[a.finding.severity] - SEVERITY_RANK[b.finding.severity];
  if (severity !== 0) return severity < 0;
  const defect = DEFECT_STRENGTH[a.node.verdict.defect] - DEFECT_STRENGTH[b.node.verdict.defect];
  return defect !== 0 ? defect > 0 : a.node.index < b.node.index;
}

function compareFindings(a: VerdictFinding, b: VerdictFinding): number {
  const severity = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
  if (severity !== 0) return severity;
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  const line = (a.line ?? 0) - (b.line ?? 0);
  if (line !== 0) return line;
  return a.problem === b.problem ? 0 : a.problem < b.problem ? -1 : 1;
}

/** Dedupe by `(file, line ?? 0, problem)`, keep max severity and the strongest node. */
function mergeFindings(nodes: readonly FanoutSucceededNode[]): VerdictFinding[] {
  const merged = new Map<string, FindingCandidate>();
  for (const node of nodes) for (const finding of node.verdict.findings) {
    const key = `${finding.file}\u0000${finding.line ?? 0}\u0000${finding.problem}`;
    const candidate: FindingCandidate = { finding, node };
    const previous = merged.get(key);
    if (previous === undefined) { merged.set(key, candidate); continue; }
    const severity = SEVERITY_RANK[finding.severity] < SEVERITY_RANK[previous.finding.severity] ? finding.severity : previous.finding.severity;
    const winner = strongerFinding(candidate, previous) ? candidate : previous;
    merged.set(key, { node: winner.node, finding: { ...previous.finding, severity, required_change: winner.finding.required_change } });
  }
  return [...merged.values()].map((candidate) => candidate.finding).sort(compareFindings);
}
/** Node evidence in index order, then coverage and normalization lines last. */
function mergeEvidence(nodes: readonly FanoutSucceededNode[], uncovered: readonly CoverageGap[], normalization: string | undefined): string[] {
  const evidence: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => { const item = raw.trim(); if (item.length > 0 && !seen.has(item)) { seen.add(item); evidence.push(item); } };
  for (const node of nodes) for (const item of node.verdict.evidence) push(item);
  for (const gap of uncovered) push(`fanout coverage: area "${gap.area}" was not verified by node ${gap.node} (${gap.reason})`);
  if (normalization !== undefined) push(normalization);
  return evidence;
}

/** Minimal step shape a progress line needs; `StepExecution` is assignable. */
export interface FanoutProgressResult {
  status: "succeeded" | "failed";
  error?: string;
  durationMs: number;
  cost?: number;
  costEstimated?: boolean;
  costKnown?: boolean;
}

/** Fan-out variants of the stack progress event, with the verify card id. */
export type FanoutProgressEvent =
  | { type: "fanout-node-start"; phase: "plan_review" | "verifying"; index: number; n: number; focus: readonly string[]; card?: string }
  | { type: "fanout-node-end"; phase: "plan_review" | "verifying"; index: number; n: number; card?: string; result: FanoutProgressResult }
  | { type: "fanout-aggregate"; phase: "plan_review" | "verifying"; card?: string; result: FanoutProgressResult };

function progressDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function progressCost(result: FanoutProgressResult): string {
  if (result.costKnown === false || result.cost === undefined) return "unknown";
  return `${result.costEstimated ? "~" : ""}$${result.cost.toFixed(4)}`;
}

function phaseLabel(phase: "plan_review" | "verifying", card: string | undefined): string {
  if (phase === "plan_review") return "plan review";
  return card === undefined ? "verify" : `verify ${card}`;
}

/** Exact CLI line for a fan-out progress event (SPEC §4.11). Pure and total. */
export function formatFanoutProgress(event: FanoutProgressEvent): string {
  const label = phaseLabel(event.phase, event.card);
  if (event.type === "fanout-node-start") {
    return `[stack] ${label} node ${event.index + 1}/${event.n} — focus: ${event.focus.join(", ")}`;
  }
  const { result } = event;
  const status =
    result.status === "succeeded"
      ? `ok (${progressDuration(result.durationMs)}, ${progressCost(result)})`
      : `failed: ${result.error ?? "unknown"} (${progressDuration(result.durationMs)}, ${progressCost(result)})`;
  if (event.type === "fanout-node-end") {
    return `[stack] ${label} node ${event.index + 1}/${event.n} — ${status}`;
  }
  return `[stack] ${label} aggregate — ${status}`;
}

type RunSummaryEntry = {
  key: string;
  phase: "plan_review" | "verifying";
  card?: string;
  generation: number;
  nodes: Array<{ index: number; focus: readonly string[]; verdict?: string; defect?: string; cost?: number; costKnown?: boolean; model?: string }>;
  aggregate?: { verdict: string; defect: string };
};

function manifestSummaryEntry(manifest: FanoutManifest): RunSummaryEntry {
  return {
    key: `${manifest.phase}\u0000${manifest.card ?? ""}`,
    phase: manifest.phase,
    ...(manifest.card !== undefined ? { card: manifest.card } : {}),
    generation: manifest.generation,
    nodes: manifest.nodes.map((node) => ({ index: node.index, focus: node.focus })),
    ...(manifest.aggregate !== undefined
      ? { aggregate: { verdict: manifest.aggregate.verdict.verdict, defect: manifest.aggregate.verdict.defect } }
      : {}),
  };
}

function storedSummaryEntry(summary: FanoutSummary): RunSummaryEntry {
  return {
    key: `${summary.phase}\u0000${summary.card ?? ""}`,
    phase: summary.phase,
    ...(summary.card !== undefined ? { card: summary.card } : {}),
    generation: summary.generation,
    nodes: summary.nodes.map((node) => ({
      index: node.index,
      focus: node.focus,
      verdict: node.verdict,
      defect: node.defect,
      cost: node.cost,
      costKnown: node.costKnown,
      model: node.model,
    })),
    aggregate: { verdict: summary.aggregate.verdict, defect: summary.aggregate.defect },
  };
}

function summaryCost(node: RunSummaryEntry["nodes"][number]): string {
  if (node.costKnown === false) return "unknown";
  if (node.cost === undefined) return "—";
  return `$${node.cost.toFixed(4)}`;
}

function summaryTitle(entry: RunSummaryEntry): string {
  const label = phaseLabel(entry.phase, entry.card);
  return `${label} generation ${entry.generation}`;
}

/**
 * Markdown fan-out block for `run.md` (SPEC §4.11): one table per phase with the
 * schema `index | focus | verdict | defect | cost | model` plus an aggregate row.
 * The active manifest wins over a stored summary for the same `(phase, card)`,
 * so a blocked run renders exactly one table for its phase (R12).
 */
export function renderFanoutRunSummary(
  active: FanoutManifest | undefined,
  summaries: readonly FanoutSummary[] = [],
): string[] {
  const entries: RunSummaryEntry[] = [];
  const seen = new Set<string>();
  if (active !== undefined) {
    const entry = manifestSummaryEntry(active);
    seen.add(entry.key);
    entries.push(entry);
  }
  for (const summary of summaries) {
    const entry = storedSummaryEntry(summary);
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    entries.push(entry);
  }
  if (entries.length === 0) return [];

  const lines: string[] = ["## Fan-out", ""];
  for (const entry of entries) {
    lines.push(`### ${summaryTitle(entry)}`, "");
    lines.push("| index | focus | verdict | defect | cost | model |");
    lines.push("|---|---|---|---|---|---|");
    for (const node of entry.nodes) {
      lines.push(
        `| ${node.index} | ${node.focus.join(", ")} | ${node.verdict ?? "—"} | ${node.defect ?? "—"} | ${summaryCost(node)} | ${node.model ?? "—"} |`,
      );
    }
    lines.push(
      entry.aggregate === undefined
        ? "| aggregate | — | pending | — | — | — |"
        : `| aggregate | — | ${entry.aggregate.verdict} | ${entry.aggregate.defect} | — | — |`,
    );
    lines.push("");
  }
  return lines;
}

/** Fixed key order, compact JSON: the byte source of `aggregateHash`. */
function canonicalAggregateJson(verdict: Verdict): string {
  const findings = verdict.findings.map(({ severity, file, line, problem, required_change }) => ({ severity, file, ...(line === undefined ? {} : { line }), problem, required_change }));
  return JSON.stringify({ verdict: verdict.verdict, defect: verdict.defect, findings, evidence: verdict.evidence });
}

/** Pure fan-in merge (SPEC §4.7): C3 decides, then findings/evidence merge into a parseable verdict. */
export function aggregateFanout(request: FanoutAggregateRequest): FanoutAggregateOutcome {
  const decision = decideFanoutAggregate(request);
  if (decision.kind === "failed") return decision;
  const nodes = request.nodes.filter((node): node is FanoutSucceededNode => node.kind === "succeeded").sort((a, b) => a.index - b.index);
  const verdict: Verdict = { verdict: decision.name, defect: decision.defect, findings: mergeFindings(nodes), evidence: mergeEvidence(nodes, decision.uncovered, decision.normalization) };
  const text = canonicalAggregateJson(verdict);
  try {
    parseVerdict(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { kind: "failed", error: `fanout aggregate is invalid: ${detail}` };
  }
  const aggregateHash = createHash("sha256").update(text, "utf8").digest("hex");
  const artifact: FanoutArtifact = { verdict, rendered: formatVerdict(verdict), uncovered: decision.uncovered, normalization: decision.normalization, aggregateHash };
  return { kind: "verdict", verdict, text, artifact, aggregateHash };
}
