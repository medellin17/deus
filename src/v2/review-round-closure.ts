import { ReviewRoundError, validateReviewRound } from "./review-round.ts";
import type { LaneFinding, LaneResult, Receipt, RoundStatus } from "./review-round.ts";
import type { FindingSeverity, Verdict, VerdictDefect, VerdictFinding } from "./verdict.ts";

/**
 * Review-round closure: parsing of the `## Закрытие замечаний` section, the
 * coverage check against the previous round's receipt, retention of
 * `openDisputed` until the raising lane withdraws the finding, fan-in dedupe
 * of lane findings (`invariants/fanout.md:19`) and the round-status →
 * `Verdict` mapping. Every function is pure — no filesystem access; callers
 * read `review-r(N-1)/receipt.json` and the round's `<lane>.json` files and
 * pass the parsed data in. Fail-closed: every refusal is a `ReviewRoundError`
 * with a machine-readable `reason`.
 */

/* ------------------------------ closure section ------------------------------ */

export type ClosureForm = "fixed" | "disputed";

export interface ClosureEntry {
  /** Normalized `lane#index` tokens, 1-based, in line order. */
  tokens: string[];
  /**
   * `fixed` = `исправлено` (also the `нарушено → исправлено` form);
   * `disputed` = `оспорено`.
   */
  form: ClosureForm;
  /** The original line, trimmed. */
  raw: string;
}

const CLOSURE_HEADING = /^##\s+Закрытие замечаний\s*$/;
const ANY_HEADING = /^##\s/;
const CLOSURE_BULLET = /^-\s+(.+)$/;
/** `lane#index`, lane = word chars, index 1-based (0 is not a finding). */
const CLOSURE_TOKEN = /^([A-Za-z0-9][A-Za-z0-9_-]*)#(\d+)$/;

/**
 * Word match with Cyrillic-aware boundaries: JS `\b` is ASCII-only, so a
 * plain `\b` would also match inside `неисправлено`.
 */
function hasWord(text: string, word: string): boolean {
  return new RegExp(`(^|[^\\p{L}\\p{N}])${word}(?=$|[^\\p{L}\\p{N}])`, "u").test(text);
}

/** Normalizes a `lane#index` token (`astra#01` → `astra#1`); null when invalid. */
function normalizedToken(token: string): string | undefined {
  const match = CLOSURE_TOKEN.exec(token);
  if (match === null || Number(match[2]) < 1) return undefined;
  return `${match[1]}#${Number(match[2])}`;
}

/**
 * The fixed forms (`исправлено → где проверено → evidence` and `нарушено →
 * исправлено → где проверено → evidence`, SPEC packet) carry the evidence as
 * the segment after the last arrow. A line without an arrow or with an empty
 * final segment is refused — the bare `- lane#1: исправлено` (F6). The
 * disputed form keeps its evidence check in the packet command.
 */
function fixedHasEvidence(formPart: string): boolean {
  const arrow = formPart.lastIndexOf("→");
  if (arrow < 0) return false;
  return formPart.slice(arrow + 1).trim().length > 0;
}

/**
 * Parses the `## Закрытие замечаний` section of a packet. Every non-empty
 * line of the section must be a closure line
 * `- <lane>#<index>[, <lane>#<index>...]: <form>...` with one of the SPEC
 * forms (`нарушено → исправлено`, `исправлено`, `оспорено`). The fixed forms
 * must carry a non-empty evidence after the arrow (SPEC packet forms); a bare
 * `- lane#1: исправлено` refuses `closure_malformed_line`. The section ends
 * at the next `##` heading or end of text. Refuses when the section is
 * missing or a line does not match the grammar.
 */
export function parseClosureSection(text: string): ClosureEntry[] {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => CLOSURE_HEADING.test(line.trim()));
  if (start < 0) {
    throw new ReviewRoundError(
      "closure_section_missing",
      "packet must contain a `## Закрытие замечаний` section",
    );
  }

  const entries: ClosureEntry[] = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line.length === 0) continue;
    if (ANY_HEADING.test(line)) break;

    const bullet = CLOSURE_BULLET.exec(line);
    if (bullet === null) {
      throw new ReviewRoundError(
        "closure_malformed_line",
        `closure line must start with "- ": ${line}`,
      );
    }
    const colon = bullet[1].indexOf(":");
    if (colon < 0) {
      throw new ReviewRoundError(
        "closure_malformed_line",
        `closure line must contain ": ": ${line}`,
      );
    }
    const tokens: string[] = [];
    for (const rawToken of bullet[1]
      .slice(0, colon)
      .split(",")
      .map((token) => token.trim())
      .filter((token) => token.length > 0)) {
      const normalized = normalizedToken(rawToken);
      if (normalized === undefined) {
        throw new ReviewRoundError(
          "closure_malformed_line",
          `invalid LANE#INDEX token (1-based index required): ${rawToken}`,
        );
      }
      tokens.push(normalized);
    }
    if (tokens.length === 0) {
      throw new ReviewRoundError(
        "closure_malformed_line",
        `closure line has no LANE#INDEX token: ${line}`,
      );
    }

    const formPart = bullet[1].slice(colon + 1).toLowerCase();
    let form: ClosureForm;
    if (hasWord(formPart, "оспорено")) form = "disputed";
    else if (hasWord(formPart, "исправлено")) form = "fixed";
    else {
      throw new ReviewRoundError(
        "closure_malformed_line",
        `closure line must state оспорено or исправлено: ${line}`,
      );
    }
    if (form === "fixed" && !fixedHasEvidence(formPart)) {
      throw new ReviewRoundError(
        "closure_malformed_line",
        `fixed closure line must carry evidence after the arrow: ${line}`,
      );
    }
    entries.push({ tokens, form, raw: line });
  }
  return entries;
}

/* --------------------------------- coverage --------------------------------- */

export interface ClosureCoverageInput {
  /** Current round N; the receipt must be the one from round N-1. */
  round: number;
  /** `review-r(N-1)/receipt.json`; `undefined` when the file is absent. */
  receipt: Receipt | undefined;
  /** Lane results `review-r(N-1)/<lane>.json` — the source of findings. */
  laneResults: readonly LaneResult[];
  /** Closure entries parsed from the current `packet.md`. */
  closure: readonly ClosureEntry[];
}

export interface ClosureCoverageResult {
  /** Every required `LANE#INDEX` token, 1-based by `findings[]` order. */
  required: string[];
  /** Required tokens covered by a closure line. */
  covered: string[];
  /** Required tokens with no closure line. */
  missing: string[];
  /** Covered tokens closed as disputed. */
  disputed: string[];
}

/**
 * Checks that every finding of the previous round is addressed by a closure
 * line. Findings are enumerated 1-based from each `<lane>.json` `findings[]`;
 * the lane set comes from `receipt.json.lanes[]`. Fail-closed: a missing
 * receipt (`missing_receipt`), a receipt that does not continue the round
 * (`round_gap`), a lane outside the receipt (`receipt_lanes_mismatch`) and
 * any uncovered finding (`closure_incomplete`) all refuse.
 */
export function checkClosureCoverage(input: ClosureCoverageInput): ClosureCoverageResult {
  validateReviewRound(input.round);
  const previousRound = input.round - 1;

  if (input.receipt === undefined) {
    throw new ReviewRoundError(
      "missing_receipt",
      `review-r${previousRound}/receipt.json is required for round ${input.round}`,
    );
  }
  if (input.receipt.round !== previousRound) {
    throw new ReviewRoundError(
      "round_gap",
      `receipt round ${input.receipt.round} does not continue round ${input.round}`,
    );
  }

  const requiredSet = new Set<string>();
  for (const result of input.laneResults) {
    if (!input.receipt.lanes.includes(result.lane)) {
      throw new ReviewRoundError(
        "receipt_lanes_mismatch",
        `lane ${result.lane} is not in receipt.lanes`,
      );
    }
    result.findings.forEach((_finding, index) => {
      requiredSet.add(`${result.lane}#${index + 1}`);
    });
  }

  const formByToken = new Map<string, ClosureForm>();
  for (const entry of input.closure) {
    for (const token of entry.tokens) {
      if (!formByToken.has(token)) formByToken.set(token, entry.form);
    }
  }

  const required = [...requiredSet];
  const covered: string[] = [];
  const missing: string[] = [];
  const disputed: string[] = [];
  for (const token of required) {
    const form = formByToken.get(token);
    if (form === undefined) {
      missing.push(token);
      continue;
    }
    covered.push(token);
    if (form === "disputed") disputed.push(token);
  }

  if (missing.length > 0) {
    throw new ReviewRoundError(
      "closure_incomplete",
      `closure section does not cover findings: ${missing.join(", ")}`,
    );
  }
  return { required, covered, missing, disputed };
}

/* --------------------------------- disputes --------------------------------- */

export interface OpenDisputedInput {
  /** `receipt.json.openDisputed` of the previous round. */
  previousOpenDisputed: readonly string[];
  /** Current-round `<lane>.json` results carrying `withdrawnFindings`. */
  laneResults: readonly LaneResult[];
  /** Closure entries of the current `packet.md` (new `оспорено` lines). */
  closure: readonly ClosureEntry[];
}

/** The lane that raised a finding — the token prefix. */
function tokenRaiser(token: string): string | undefined {
  const match = CLOSURE_TOKEN.exec(token);
  return match === null ? undefined : match[1];
}

/**
 * Computes the round's `openDisputed`. A disputed finding stays open until
 * the lane that raised it withdraws the finding in the next round through
 * `withdrawnFindings: ["<lane>#<index>"]` in its own `<lane>.json`; a
 * withdrawal by another lane does not resolve it, and neither does a closure
 * line (`оспорено` again or even `исправлено`). New `оспорено` closure
 * entries join the set. Order: carried-over tokens first, then new ones,
 * deduplicated.
 */
export function computeOpenDisputed(input: OpenDisputedInput): string[] {
  const withdrawnByRaiser = new Set<string>();
  for (const result of input.laneResults) {
    for (const token of result.withdrawnFindings ?? []) {
      withdrawnByRaiser.add(`${result.lane}\u0000${token}`);
    }
  }

  const open: string[] = [];
  const seen = new Set<string>();
  for (const token of input.previousOpenDisputed) {
    if (seen.has(token)) continue;
    seen.add(token);
    const raiser = tokenRaiser(token);
    if (raiser !== undefined && withdrawnByRaiser.has(`${raiser}\u0000${token}`)) continue;
    open.push(token);
  }
  for (const entry of input.closure) {
    if (entry.form !== "disputed") continue;
    for (const token of entry.tokens) {
      if (seen.has(token)) continue;
      seen.add(token);
      open.push(token);
    }
  }
  return open;
}

/**
 * `accepted` refuses while any disputed finding is still open (SPEC record:
 * `accepted` with any finding or an un-withdrawn disputed finding is refused).
 */
export function acceptanceBlocked(openDisputed: readonly string[]): boolean {
  return openDisputed.length > 0;
}

/* ---------------------------------- fan-in ---------------------------------- */

const SEVERITY_RANK: Record<FindingSeverity, number> = { critical: 0, major: 1, minor: 2, info: 3 };

/** Defect class priority: spec > environment > plan > code (none is weakest). */
const DEFECT_STRENGTH: Record<VerdictDefect, number> = {
  none: 0,
  code: 1,
  plan: 2,
  environment: 3,
  spec: 4,
};

function compareFindings(a: LaneFinding, b: LaneFinding): number {
  const severity = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
  if (severity !== 0) return severity;
  const fileA = a.file ?? "";
  const fileB = b.file ?? "";
  if (fileA !== fileB) return fileA < fileB ? -1 : 1;
  const line = (a.line ?? 0) - (b.line ?? 0);
  if (line !== 0) return line;
  return a.problem === b.problem ? 0 : a.problem < b.problem ? -1 : 1;
}

/**
 * Fan-in of lane findings (`invariants/fanout.md:19`): dedupe by
 * `(file, line ?? 0, problem)`, keep the maximum severity, deterministic
 * order (severity, file, line, problem). A finding without `line` and the
 * same finding with `line: 0` are the same finding. Pure.
 */
export function fanInLaneFindings(laneResults: readonly LaneResult[]): LaneFinding[] {
  const merged = new Map<string, LaneFinding>();
  for (const result of laneResults) {
    for (const finding of result.findings) {
      const key = `${finding.file ?? ""}\u0000${finding.line ?? 0}\u0000${finding.problem}`;
      const previous = merged.get(key);
      if (previous === undefined || SEVERITY_RANK[finding.severity] < SEVERITY_RANK[previous.severity]) {
        merged.set(key, { ...finding });
      }
    }
  }
  return [...merged.values()].sort(compareFindings);
}

/** The strongest defect class by priority `spec > environment > plan > code`. */
export function strongestDefect(defects: readonly VerdictDefect[]): VerdictDefect | undefined {
  let best: VerdictDefect | undefined;
  for (const defect of defects) {
    if (best === undefined || DEFECT_STRENGTH[defect] > DEFECT_STRENGTH[best]) best = defect;
  }
  return best;
}

/* ----------------------------- status → Verdict ----------------------------- */

export interface RoundVerdictInput {
  status: RoundStatus;
  /** Aggregated findings carried into the verdict. */
  findings?: VerdictFinding[];
  /** Evidence carried into the verdict. */
  evidence?: string[];
  /** Defect candidates; the strongest wins by priority, else the default. */
  defects?: readonly VerdictDefect[];
}

/**
 * Maps a round status to a `Verdict` (SPEC record): `accepted ↔ pass/none`,
 * `needs_changes ↔ changes_requested`, `incomplete ↔ blocked` with the defect
 * by priority `spec > environment > plan > code`, otherwise `environment`.
 * `blocked` cannot carry `plan` (verdict.ts), so `blocked+plan` is normalized
 * to `code`.
 */
export function roundStatusToVerdict(input: RoundVerdictInput): Verdict {
  const findings = input.findings ?? [];
  const evidence = input.evidence ?? [];

  if (input.status === "accepted") {
    return { verdict: "pass", defect: "none", findings, evidence };
  }
  if (input.status === "needs_changes") {
    const candidates = (input.defects ?? []).filter(
      (defect) => defect === "code" || defect === "plan" || defect === "spec",
    );
    return { verdict: "changes_requested", defect: strongestDefect(candidates) ?? "code", findings, evidence };
  }

  const candidates = (input.defects ?? []).filter((defect) => defect !== "none");
  const chosen = strongestDefect(candidates) ?? "environment";
  return { verdict: "blocked", defect: chosen === "plan" ? "code" : chosen, findings, evidence };
}