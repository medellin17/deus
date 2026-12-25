import fs from "node:fs";
import path from "node:path";

import {
  ReviewRoundError,
  canonicalJson,
  validateReviewRound,
} from "./review-round.ts";
import type { LaneResult, Receipt, RoundStatus } from "./review-round.ts";
import { verify } from "./review-round-verify.ts";
import type { PinnedPacket } from "./review-round-packet.ts";
import {
  acceptanceBlocked,
  computeOpenDisputed,
  fanInLaneFindings,
  parseClosureSection,
  roundStatusToVerdict,
  strongestDefect,
} from "./review-round-closure.ts";
import type { ClosureEntry } from "./review-round-closure.ts";
import type { Verdict, VerdictDefect, VerdictFinding, VerdictName } from "./verdict.ts";

/**
 * The `record` command of the review round (SPEC "record"): the final
 * fail-closed synthesis of a round. It runs `verify` first (FAIL refuses
 * before any write), cross-checks every lane claim against the pinned packet,
 * the lane result files and the runner's `run.json`, folds the lanes with the
 * C2 fan-in functions, applies the status matrix without voting and writes
 * `receipt.json`.
 *
 * Decisions (documented for the verifier):
 *
 * - `--status` is the orchestrator's claim. The matrix computes the round
 *   status by priority `needs_changes > incomplete > accepted`; a claim that
 *   contradicts the computed status is refused (`status_mismatch`), and
 *   `accepted` additionally refuses with any finding or an un-withdrawn
 *   `openDisputed` (`accepted_with_findings` / `accepted_with_open_disputed`).
 * - `openDisputed` blocks `accepted` and lifts the computed status to
 *   `needs_changes`: an open disputed finding still needs attention.
 * - Optional advice is `residual_risks`; it never affects the matrix
 *   (DESIGN:78 — optional advice does not create a round).
 * - Defect candidates come from the `run.json` step verdicts of succeeded
 *   steps (`StepExecution.verdict.defect`). `blocked+plan` is normalized to
 *   `code` by C2; record appends the deterministic note the C2 verifier asked
 *   for (fanout.ts `PLAN_NORMALIZATION` pattern).
 * - `run.json` is found by walking up from `taskDir` for
 *   `.deus/runs/<runId>/run.json`; the last step entry with the id wins
 *   (a resumed run may have rerun the same step, as in sessions.ts).
 * - `receipt.json.lanes` is `string[]` — the names of the lanes that carry a
 *   valid current result (`<lane>.json`), in `packet.json.lanes` order. The
 *   shared `Receipt` type (C1) types `lanes` as `string[]`, C2 consumes it
 *   with `includes` and C3's `requireClosure` additionally requires a
 *   `<lane>.json` for every receipt lane; lanes without a current result
 *   (unavailable, absent, malformed, incomplete) therefore stay out of the
 *   receipt and their data remains in `<lane>.json` only — including them
 *   would reproduce the same class of defect (`lane_result_missing` on
 *   round ≥ 2).
 * - `record` overwrites an existing `receipt.json` (re-recording a round is
 *   allowed; the packet stays pinned).
 */

const ROUND_STATUSES: readonly RoundStatus[] = ["accepted", "needs_changes", "incomplete"];

const VERDICT_NAMES: readonly VerdictName[] = ["pass", "changes_requested", "blocked"];

const SEVERITIES: readonly string[] = ["critical", "major", "minor", "info"];

const DEFECTS: readonly VerdictDefect[] = ["code", "plan", "spec", "environment", "none"];

/** Deterministic note for `blocked+plan` → `code` (C2 verifier's remark). */
const PLAN_NORMALIZATION_NOTE =
  "record: round defect plan normalized to code (blocked cannot carry plan)";

/* ------------------------------ lane claims -------------------------------- */

export type LaneClaimStatus =
  | "pass"
  | "changes_requested"
  | "blocked"
  | "unavailable"
  | "malformed"
  | "incomplete";

const LANE_CLAIM_STATUSES: readonly LaneClaimStatus[] = [
  "pass",
  "changes_requested",
  "blocked",
  "unavailable",
  "malformed",
  "incomplete",
];

export interface RecordLaneClaim {
  lane: string;
  status: LaneClaimStatus;
  /** `<lane>.json` path relative to `review-rN/` or absolute; `none` when absent. */
  result: string;
  /** `runId=<id>,step=<stepId>`; required for real results. */
  meta?: { runId: string; step: string };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses one `--lane <lane>:<status>:<result>[:<meta>]` spec (SPEC "record").
 * `status ∈ {pass, changes_requested, blocked, unavailable, malformed,
 * incomplete}`; `result` is a path relative to `review-rN/` or absolute, or
 * `none`; `meta` is `runId=<id>,step=<stepId>`. Fail-closed: any grammar
 * violation is a `ReviewRoundError`.
 */
export function parseLaneClaim(spec: string): RecordLaneClaim {
  const parts = spec.split(":");
  if (parts.length < 3 || parts.length > 4) {
    throw new ReviewRoundError(
      "invalid_lane_spec",
      `lane spec must be <lane>:<status>:<result>[:<meta>]: ${spec}`,
    );
  }
  const lane = parts[0].trim();
  const status = parts[1].trim();
  const result = parts[2].trim();
  if (lane.length === 0) {
    throw new ReviewRoundError("invalid_lane_spec", `lane name is empty: ${spec}`);
  }
  if (!LANE_CLAIM_STATUSES.includes(status as LaneClaimStatus)) {
    throw new ReviewRoundError(
      "invalid_lane_spec",
      `lane status must be one of ${LANE_CLAIM_STATUSES.join(", ")}: ${spec}`,
    );
  }
  if (result.length === 0) {
    throw new ReviewRoundError("invalid_lane_spec", `lane result is empty: ${spec}`);
  }
  const claim: RecordLaneClaim = { lane, status: status as LaneClaimStatus, result };
  if (parts.length === 4) {
    claim.meta = parseLaneMeta(parts[3], spec);
  }
  return claim;
}

function parseLaneMeta(raw: string, spec: string): { runId: string; step: string } {
  const fields = new Map<string, string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      throw new ReviewRoundError("invalid_lane_meta", `meta field must be key=value: ${raw}`);
    }
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (value.length === 0) {
      throw new ReviewRoundError("invalid_lane_meta", `meta field ${key} is empty: ${raw}`);
    }
    if (key !== "runId" && key !== "step") {
      throw new ReviewRoundError("invalid_lane_meta", `unknown meta field ${key}: ${raw}`);
    }
    if (fields.has(key)) {
      throw new ReviewRoundError("invalid_lane_meta", `duplicate meta field ${key}: ${raw}`);
    }
    if (key === "runId" && (value.includes("/") || value.includes("\\"))) {
      throw new ReviewRoundError("invalid_lane_meta", `meta runId must not contain a path separator: ${raw}`);
    }
    fields.set(key, value);
  }
  const runId = fields.get("runId");
  const step = fields.get("step");
  if (runId === undefined || step === undefined) {
    throw new ReviewRoundError("invalid_lane_meta", `meta must carry runId and step: ${raw}`);
  }
  return { runId, step };
}

/* ------------------------------ lane results ------------------------------- */

/**
 * Strict lane-result shape check. `undefined` means malformed (unparseable or
 * not a valid `<lane>.json`): every required field present, findings
 * well-formed, arrays of strings.
 */
function parseLaneResult(value: unknown): LaneResult | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.lane !== "string" || value.lane.length === 0) return undefined;
  if (typeof value.packetSha256 !== "string" || value.packetSha256.length === 0) return undefined;
  if (typeof value.revisionSha256 !== "string" || value.revisionSha256.length === 0) return undefined;
  if (typeof value.status !== "string") return undefined;
  if (!Array.isArray(value.findings)) return undefined;
  for (const finding of value.findings) {
    if (!isRecord(finding)) return undefined;
    if (typeof finding.severity !== "string" || !SEVERITIES.includes(finding.severity)) return undefined;
    if (typeof finding.problem !== "string" || finding.problem.trim().length === 0) return undefined;
    if (finding.file !== undefined && typeof finding.file !== "string") return undefined;
    if (finding.line !== undefined && (!Number.isInteger(finding.line) || (finding.line as number) < 1)) return undefined;
  }
  if (!Array.isArray(value.evidence) || !value.evidence.every((item) => typeof item === "string" && item.trim().length > 0)) {
    return undefined;
  }
  if (!Array.isArray(value.residual_risks) || !value.residual_risks.every((item) => typeof item === "string" && item.trim().length > 0)) {
    return undefined;
  }
  if (value.withdrawnFindings !== undefined && (!Array.isArray(value.withdrawnFindings) || !value.withdrawnFindings.every((item) => typeof item === "string"))) {
    return undefined;
  }
  if (value.runRef !== undefined && typeof value.runRef !== "string") return undefined;
  return value as unknown as LaneResult;
}

function readJsonFile(file: string, reason: string, detail: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    throw new ReviewRoundError(reason, detail);
  }
  return value;
}

/** Resolves a claim `result` against `review-rN/` (relative or absolute). */
function resolveResultPath(reviewDir: string, raw: string): string {
  return path.isAbsolute(raw) ? raw : path.resolve(reviewDir, raw);
}

/* --------------------------------- run.json -------------------------------- */

type MetaMode = "real" | "unavailable" | "lenient";

/**
 * Walks up from `taskDir` for `.deus/runs/<runId>/run.json`; the first
 * ancestor that carries it wins.
 */
function findRunJson(taskDir: string, runId: string): string | undefined {
  let dir = path.resolve(taskDir);
  for (;;) {
    const candidate = path.join(dir, ".deus", "runs", runId, "run.json");
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function parseRunJson(file: string): Record<string, unknown> {
  const value = readJsonFile(file, "invalid_run_state", `${file} is not valid JSON`);
  if (!isRecord(value)) {
    throw new ReviewRoundError("invalid_run_state", `${file} is not a JSON object`);
  }
  const steps = value.steps;
  if (steps !== undefined && !Array.isArray(steps)) {
    throw new ReviewRoundError("invalid_run_state", `${file}.steps is not an array`);
  }
  return value;
}

/**
 * F7 (SPEC "record"): runner metadata is foreign when `run.json` carries no
 * `reviewRound` or its `packetSha256` differs from the current packet's. Both
 * refuse `foreign_run_metadata`, in every claim mode.
 */
function checkForeignMetadata(state: Record<string, unknown>, packet: PinnedPacket): void {
  const reviewRound = state.reviewRound;
  if (reviewRound === undefined) {
    throw new ReviewRoundError(
      "foreign_run_metadata",
      "run.json carries no reviewRound; the run does not belong to this review round",
    );
  }
  if (!isRecord(reviewRound)) {
    throw new ReviewRoundError("invalid_run_state", "run.json.reviewRound is not an object");
  }
  const packetSha256 = reviewRound.packetSha256;
  if (typeof packetSha256 !== "string") {
    throw new ReviewRoundError("invalid_run_state", "run.json.reviewRound.packetSha256 is not a string");
  }
  if (packetSha256 !== packet.packetSha256) {
    throw new ReviewRoundError(
      "foreign_run_metadata",
      `run.json.reviewRound.packetSha256 ${packetSha256} differs from the current packet ${packet.packetSha256}`,
    );
  }
}

function findStepEntry(steps: unknown[], stepId: string): Record<string, unknown> | undefined {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const entry = steps[index];
    if (!isRecord(entry)) continue;
    if (entry.stepId === stepId) return entry;
  }
  return undefined;
}

function stepDefect(entry: Record<string, unknown>): VerdictDefect | undefined {
  const verdict = entry.verdict;
  if (!isRecord(verdict)) return undefined;
  const defect = verdict.defect;
  if (typeof defect !== "string") return undefined;
  if (!DEFECTS.includes(defect as VerdictDefect)) return undefined;
  return defect as VerdictDefect;
}

/**
 * Cross-checks a claim's runner meta against `run.json`. `real` requires a
 * found run, a found step and `status === "succeeded"` (otherwise
 * `unpublished_run`) and extracts the step's defect class; `unavailable`
 * refuses a failed step (`unavailable_step_failed`); `lenient` only checks
 * foreign run metadata.
 */
function checkMeta(taskDir: string, meta: { runId: string; step: string }, packet: PinnedPacket, mode: MetaMode): VerdictDefect | undefined {
  const file = findRunJson(taskDir, meta.runId);
  if (file === undefined) {
    if (mode === "real") {
      throw new ReviewRoundError(
        "unpublished_run",
        `no run.json for ${meta.runId} found from ${taskDir}`,
      );
    }
    return undefined;
  }
  const state = parseRunJson(file);
  checkForeignMetadata(state, packet);
  const steps = Array.isArray(state.steps) ? (state.steps as unknown[]) : [];
  const entry = findStepEntry(steps, meta.step);
  if (entry === undefined) {
    if (mode === "real") {
      throw new ReviewRoundError(
        "unpublished_run",
        `run.json for ${meta.runId} has no recorded result for step ${meta.step}`,
      );
    }
    return undefined;
  }
  const status = entry.status;
  if (typeof status !== "string") {
    throw new ReviewRoundError("invalid_run_state", `step ${meta.step} of ${meta.runId} has no string status`);
  }
  if (mode === "real") {
    if (status !== "succeeded") {
      throw new ReviewRoundError(
        "unpublished_run",
        `step ${meta.step} of ${meta.runId} is ${status}; a real result requires a succeeded step`,
      );
    }
    return stepDefect(entry);
  }
  if (mode === "unavailable" && status === "failed") {
    throw new ReviewRoundError(
      "unavailable_step_failed",
      `step ${meta.step} of ${meta.runId} is failed`,
    );
  }
  return undefined;
}

/* ------------------------------ lane resolution ---------------------------- */

type LaneOutcome = "available" | "unavailable" | "malformed" | "incomplete" | "absent";

interface ResolvedLane {
  lane: string;
  outcome: LaneOutcome;
  mandatoryCheck: boolean;
  result?: LaneResult;
  defect?: VerdictDefect;
}

function resolveRealClaim(claim: RecordLaneClaim, reviewDir: string, packet: PinnedPacket): LaneResult {
  if (claim.meta === undefined) {
    throw new ReviewRoundError(
      "lane_meta_required",
      `lane ${claim.lane} claims a real result; meta runId/step is required`,
    );
  }
  if (claim.result === "none") {
    throw new ReviewRoundError(
      "lane_result_required",
      `lane ${claim.lane} claims a real result; a result path is required`,
    );
  }
  const file = resolveResultPath(reviewDir, claim.result);
  if (!fs.existsSync(file)) {
    throw new ReviewRoundError("lane_result_missing", `lane result ${file} does not exist`);
  }
  const value = readJsonFile(file, "lane_result_malformed", `${file} is not valid JSON`);
  const result = parseLaneResult(value);
  if (result === undefined) {
    throw new ReviewRoundError("lane_result_malformed", `${file} is not a valid lane result`);
  }
  if (!packet.lanes.includes(result.lane)) {
    throw new ReviewRoundError("lane_not_in_packet", `lane result ${result.lane} is not in packet.json.lanes`);
  }
  if (result.lane !== path.basename(file, ".json")) {
    throw new ReviewRoundError(
      "lane_file_mismatch",
      `lane result ${result.lane} does not match its file name ${path.basename(file)}`,
    );
  }
  if (result.packetSha256 !== packet.packetSha256 || result.revisionSha256 !== packet.revisionSha256) {
    throw new ReviewRoundError(
      "lane_result_foreign",
      `${file} carries packetSha256/revisionSha256 of another packet`,
    );
  }
  if (!VERDICT_NAMES.includes(result.status as VerdictName)) {
    throw new ReviewRoundError(
      "lane_status_invalid",
      `${file} carries status ${result.status}; expected pass, changes_requested or blocked`,
    );
  }
  if (result.status !== claim.status) {
    throw new ReviewRoundError(
      "lane_status_mismatch",
      `lane ${claim.lane} claims ${claim.status} but ${file} carries ${result.status}`,
    );
  }
  return result;
}

/**
 * An `unavailable` lane must carry no current result: a conventional
 * `<lane>.json` (or an explicit result path) with findings, a malformed file
 * or any current valid result is refused — findings or malformed are never
 * "unavailable" (DESIGN:77).
 */
function resolveUnavailable(lane: string, claim: RecordLaneClaim | undefined, reviewDir: string, packet: PinnedPacket): void {
  const explicit = claim !== undefined && claim.result !== "none";
  const file = explicit
    ? resolveResultPath(reviewDir, claim?.result as string)
    : path.join(reviewDir, `${lane}.json`);
  if (!fs.existsSync(file)) {
    if (explicit) {
      throw new ReviewRoundError("lane_result_missing", `lane result ${file} does not exist`);
    }
    return;
  }
  const value = readJsonFile(file, "unavailable_malformed", `${file} is not valid JSON`);
  const result = parseLaneResult(value);
  if (result === undefined) {
    throw new ReviewRoundError("unavailable_malformed", `${file} is not a valid lane result`);
  }
  if (result.lane !== lane) {
    throw new ReviewRoundError("lane_file_mismatch", `${file} carries lane ${result.lane}, not ${lane}`);
  }
  const current = result.packetSha256 === packet.packetSha256 && result.revisionSha256 === packet.revisionSha256;
  if (!current) return; // stale: another packet's result — not this round's evidence
  if (result.findings.length > 0) {
    throw new ReviewRoundError(
      "unavailable_with_findings",
      `lane ${lane} is unavailable but its result carries ${result.findings.length} finding(s)`,
    );
  }
  throw new ReviewRoundError(
    "unavailable_with_result",
    `lane ${lane} is unavailable but ${file} carries a current result`,
  );
}

function resolveMalformedClaim(claim: RecordLaneClaim, reviewDir: string): void {
  if (claim.result === "none") return;
  const file = resolveResultPath(reviewDir, claim.result);
  if (!fs.existsSync(file)) {
    throw new ReviewRoundError("lane_result_missing", `lane result ${file} does not exist`);
  }
  const value = readJsonFile(file, "lane_result_malformed", `${file} is not valid JSON`);
  if (parseLaneResult(value) !== undefined) {
    throw new ReviewRoundError(
      "lane_not_malformed",
      `${file} is a valid lane result but the claim says malformed`,
    );
  }
}

/* ------------------------------- previous round ---------------------------- */

function readPreviousOpenDisputed(taskDir: string, round: number): string[] {
  if (round === 1) return [];
  const file = path.join(taskDir, `review-r${round - 1}`, "receipt.json");
  // SPEC record (F2): round N > 1 requires the previous receipt to carry
  // `openDisputed`; a missing one refuses `missing_receipt` instead of
  // silently reading an empty set.
  if (!fs.existsSync(file)) {
    throw new ReviewRoundError(
      "missing_receipt",
      `review-r${round - 1}/receipt.json is required for round ${round}`,
    );
  }
  const value = readJsonFile(file, "invalid_receipt_file", `${file} is not valid JSON`);
  if (!isRecord(value)) {
    throw new ReviewRoundError("invalid_receipt_file", `${file} is not a JSON object`);
  }
  const openDisputed = value.openDisputed;
  if (openDisputed === undefined) return [];
  if (!Array.isArray(openDisputed) || !openDisputed.every((token) => typeof token === "string")) {
    throw new ReviewRoundError("invalid_receipt_file", `${file}.openDisputed is not a string array`);
  }
  return openDisputed as string[];
}

function readClosure(reviewDir: string): ClosureEntry[] {
  const file = path.join(reviewDir, "packet.md");
  const text = fs.readFileSync(file, "utf-8");
  try {
    return parseClosureSection(text);
  } catch (err) {
    if (err instanceof ReviewRoundError && err.reason === "closure_section_missing") return [];
    throw err;
  }
}

/* ---------------------------------- record --------------------------------- */

export interface RecordResult {
  /** The written receipt; `lanes` are the lane names with a current result. */
  receipt: Receipt;
  verdict: Verdict;
}

export interface RecordOptions {
  taskDir: string;
  round: number;
  /** `--status`: the orchestrator's claim; the matrix must agree. */
  status: RoundStatus;
  /** `--lane` entries. */
  lanes: RecordLaneClaim[];
  /** `--unavailable` lanes. */
  unavailable?: string[];
  /** Passed through to `verify`. */
  head?: string;
  /** Passed through to `verify`. */
  diffFile?: string;
  /** Passed through to `verify`. */
  paths?: string[];
}

/**
 * Records the round. Refusals, in order: `verify` FAIL (`verify_failed`
 * before any write), invalid status, unknown/duplicate lanes, per-lane
 * claim-vs-evidence refusals (`lane_meta_required`, `lane_result_required`,
 * `lane_result_missing`, `lane_result_malformed`, `lane_not_in_packet`,
 * `lane_file_mismatch`, `lane_result_foreign`, `lane_status_invalid`,
 * `lane_status_mismatch`, `lane_not_malformed`), runner-meta refusals
 * (`foreign_run_metadata`, `unpublished_run`, `unavailable_step_failed`),
 * unavailable contradictions (`unavailable_with_findings`,
 * `unavailable_malformed`, `unavailable_with_result`), `missing_receipt` for
 * round N > 1 without `review-r(N-1)/receipt.json`, `accepted_with_findings`,
 * `accepted_with_open_disputed` and `status_mismatch`. On success it writes
 * `receipt.json` and returns the receipt plus the mapped `Verdict`.
 */
export function record(options: RecordOptions): RecordResult {
  validateReviewRound(options.round);
  if (!ROUND_STATUSES.includes(options.status)) {
    throw new ReviewRoundError("invalid_status", `status must be one of ${ROUND_STATUSES.join(", ")}: ${options.status}`);
  }

  // 1. verify first — FAIL refuses before any write.
  verify({
    taskDir: options.taskDir,
    round: options.round,
    head: options.head,
    diffFile: options.diffFile,
    paths: options.paths,
  });

  const taskDir = path.resolve(options.taskDir);
  const reviewDir = path.join(taskDir, `review-r${options.round}`);
  const packet = readPinnedPacket(reviewDir);

  // 2. Claims must name expected lanes and appear once.
  const claimsByLane = new Map<string, RecordLaneClaim>();
  for (const claim of options.lanes) {
    if (!packet.lanes.includes(claim.lane)) {
      throw new ReviewRoundError("unknown_lane", `lane ${claim.lane} is not in packet.json.lanes`);
    }
    if (claimsByLane.has(claim.lane)) {
      throw new ReviewRoundError("duplicate_lane", `lane ${claim.lane} is claimed twice`);
    }
    claimsByLane.set(claim.lane, claim);
  }
  const unavailableSet = new Set(options.unavailable ?? []);
  for (const lane of options.unavailable ?? []) {
    if (!packet.lanes.includes(lane)) {
      throw new ReviewRoundError("unknown_lane", `lane ${lane} is not in packet.json.lanes`);
    }
    if (claimsByLane.has(lane)) {
      throw new ReviewRoundError("duplicate_lane", `lane ${lane} is claimed and unavailable at once`);
    }
  }

  // 3. Resolve every expected lane.
  const resolved: ResolvedLane[] = [];
  for (const lane of packet.lanes) {
    const claim = claimsByLane.get(lane);
    const listed = unavailableSet.has(lane);
    if (claim === undefined && !listed) {
      resolved.push({ lane, outcome: "absent", mandatoryCheck: false });
      continue;
    }
    const status: LaneClaimStatus = claim?.status ?? "unavailable";
    switch (status) {
      case "pass":
      case "changes_requested":
      case "blocked": {
        const result = resolveRealClaim(claim as RecordLaneClaim, reviewDir, packet);
        const defect = checkMeta(taskDir, (claim as RecordLaneClaim).meta as { runId: string; step: string }, packet, "real");
        // SPEC record (F4 matrix): `blocked` (провал) with no findings is not
        // a substantive "no findings" result — it never closes the round. Only
        // a `pass` lane closes the round, and only against an `unavailable`
        // sibling, never a `blocked` one. `changes_requested` with evidence
        // still counts as a mandatory check.
        const mandatory =
          result.status === "pass" ||
          (result.status !== "blocked" && result.evidence.length > 0);
        resolved.push({ lane, outcome: "available", mandatoryCheck: mandatory, result, defect });
        break;
      }
      case "unavailable": {
        if (claim?.meta !== undefined) checkMeta(taskDir, claim.meta, packet, "unavailable");
        resolveUnavailable(lane, claim, reviewDir, packet);
        resolved.push({ lane, outcome: "unavailable", mandatoryCheck: false });
        break;
      }
      case "malformed": {
        if (claim?.meta !== undefined) checkMeta(taskDir, claim.meta, packet, "lenient");
        resolveMalformedClaim(claim as RecordLaneClaim, reviewDir);
        resolved.push({ lane, outcome: "malformed", mandatoryCheck: false });
        break;
      }
      case "incomplete": {
        if (claim?.meta !== undefined) checkMeta(taskDir, claim.meta, packet, "lenient");
        resolved.push({ lane, outcome: "incomplete", mandatoryCheck: false });
        break;
      }
    }
  }

  // 4. C2 synthesis: fan-in findings, openDisputed, matrix.
  const availableResults: LaneResult[] = [];
  for (const item of resolved) {
    if (item.outcome === "available" && item.result !== undefined) availableResults.push(item.result);
  }
  const findings = fanInLaneFindings(availableResults);
  const previousOpenDisputed = readPreviousOpenDisputed(taskDir, options.round);
  const closure = readClosure(reviewDir);
  const openDisputed = computeOpenDisputed({ previousOpenDisputed, laneResults: availableResults, closure });

  const contributors = resolved.filter(
    (item) =>
      item.outcome === "absent" ||
      item.outcome === "malformed" ||
      item.outcome === "incomplete" ||
      (item.outcome === "available" && !item.mandatoryCheck),
  );
  const mandatoryCount = resolved.filter((item) => item.outcome === "available" && item.mandatoryCheck).length;

  let computed: RoundStatus;
  if (findings.length > 0 || acceptanceBlocked(openDisputed)) computed = "needs_changes";
  else if (contributors.length > 0) computed = "incomplete";
  else if (mandatoryCount === 0) computed = "incomplete";
  else computed = "accepted";

  // 5. Claim reconciliation — before roundStatusToVerdict (SPEC record).
  if (options.status === "accepted") {
    if (findings.length > 0) {
      throw new ReviewRoundError(
        "accepted_with_findings",
        `accepted is refused: the round carries ${findings.length} finding(s)`,
      );
    }
    if (acceptanceBlocked(openDisputed)) {
      throw new ReviewRoundError(
        "accepted_with_open_disputed",
        `accepted is refused: openDisputed carries ${openDisputed.join(", ")}`,
      );
    }
  }
  if (options.status !== computed) {
    throw new ReviewRoundError(
      "status_mismatch",
      `status ${options.status} contradicts the computed status ${computed}`,
    );
  }

  // 6. Verdict mapping through C2 (no third rank table).
  const verdictFindings: VerdictFinding[] = findings.map((finding) => ({
    severity: finding.severity,
    file: finding.file ?? "(unspecified)",
    ...(finding.line === undefined ? {} : { line: finding.line }),
    problem: finding.problem,
    required_change: finding.problem,
  }));
  const evidence: string[] = [];
  for (const item of resolved) {
    if (item.outcome === "available" && item.result !== undefined) {
      for (const entry of item.result.evidence) evidence.push(entry);
    }
  }
  const defects: VerdictDefect[] = [];
  for (const item of resolved) {
    if (item.defect !== undefined) defects.push(item.defect);
  }

  const verdict = roundStatusToVerdict({ status: computed, findings: verdictFindings, evidence, defects });

  // C2 normalizes blocked+plan to code without a note; record carries the
  // deterministic note the C2 verifier asked for.
  if (computed === "incomplete" && strongestDefect(defects) === "plan") {
    verdict.evidence.push(PLAN_NORMALIZATION_NOTE);
  }

  // parseVerdict: a blocked verdict requires a finding or evidence.
  if (verdict.verdict === "blocked" && verdict.findings.length === 0 && verdict.evidence.length === 0) {
    verdict.evidence.push(`record: round ${options.round} has no mandatory check`);
  }

  // 7. Receipt: `lanes` are the names of the lanes with a valid current
  // result, in `packet.json.lanes` order (the shared `Receipt` contract).
  const receipt: Receipt = {
    round: options.round,
    status: computed,
    packetSha256: packet.packetSha256,
    revisionSha256: packet.revisionSha256,
    lanes: resolved
      .filter((item) => item.outcome === "available")
      .map((item) => item.lane),
    openDisputed,
    timestamps: { recordedAt: new Date().toISOString() },
  };
  fs.writeFileSync(path.join(reviewDir, "receipt.json"), canonicalJson(receipt));
  return { receipt, verdict };
}

/* ------------------------------- packet read ------------------------------- */

function readPinnedPacket(reviewDir: string): PinnedPacket {
  const file = path.join(reviewDir, "packet.json");
  if (!fs.existsSync(file)) {
    throw new ReviewRoundError("packet_json_missing", `${file} does not exist`);
  }
  const value = readJsonFile(file, "invalid_packet_file", `${file} is not valid JSON`);
  if (!isRecord(value)) {
    throw new ReviewRoundError("invalid_packet_file", `${file} is not a JSON object`);
  }
  if (typeof value.packetSha256 !== "string" || typeof value.revisionSha256 !== "string" || !Array.isArray(value.inputs)) {
    throw new ReviewRoundError("invalid_packet_file", `${file} is missing packetSha256, revisionSha256 or inputs`);
  }
  const lanes = value.lanes;
  if (!Array.isArray(lanes) || lanes.length === 0 || !lanes.every((lane) => typeof lane === "string")) {
    throw new ReviewRoundError("invalid_packet_file", `${file}.lanes must be a non-empty string array`);
  }
  return value as unknown as PinnedPacket;
}