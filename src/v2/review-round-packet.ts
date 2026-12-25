import fs from "node:fs";
import path from "node:path";

import { ReviewRoundError, canonicalJson, sha256, validateReviewRound } from "./review-round.ts";
import type { LaneResult, Receipt, Revision } from "./review-round.ts";
import { checkClosureCoverage, parseClosureSection } from "./review-round-closure.ts";

/**
 * The `packet` command of the review round (SPEC "packet"): validates the
 * packet against the pinned revision and the previous round's receipt,
 * freezes `inputs/` as read-only copies and writes `packet.json`. Pure
 * decision functions live in `review-round-closure.ts`; this module is the
 * filesystem shell. Fail-closed: every refusal is a `ReviewRoundError` with a
 * machine-readable `reason`.
 */

/** Canonical lane ids (SPEC "Имена линий и ожидаемый набор"). */
export const CANONICAL_LANES: readonly string[] = [
  "reviewer-start-hy4-flash-high",
  "reviewer-final-hy4-flash-high",
  "explore-strata-xhigh",
  "implementer-strata-xhigh",
  "implementer-local-strata-xhigh",
  "verifier-strata-xhigh",
  "docs-strata-xhigh",
];

/** Expected set of a round when `--lanes` is not given: both reviewer lanes. */
export const DEFAULT_LANES: readonly string[] = [
  "reviewer-start-hy4-flash-high",
  "reviewer-final-hy4-flash-high",
];

/** One read-only input of the pinned packet; `path` is relative to `review-rN`. */
export interface PinnedPacketInput {
  path: string;
  sha256: string;
  mode: "0400";
}

/** `<task-dir>/review-rN/packet.json`. */
export interface PinnedPacket {
  packetSha256: string;
  revisionSha256: string;
  lanes: string[];
  inputs: PinnedPacketInput[];
}

export interface PacketOptions {
  taskDir: string;
  round: number;
  /** `--file <packet.md>`: packet source, hashed and copied canonically. */
  file: string;
  /** `--method-baseline <dir>`: recursive copy into `inputs/method/`. */
  methodBaseline?: string;
  /** `--lanes <id,...>`: explicit expected set from canonical names. */
  lanes?: string[];
}

interface InputCopy {
  /** Path relative to `review-rN`, posix separators (`inputs/method.md`). */
  rel: string;
  bytes: Buffer;
}

/** Unfilled placeholders: exact regexes from the SPEC. */
const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /\{\{[^{}]*\}\}/,
  /\[(?:TODO|TBD|вставить|заполнить|PLACEHOLDER)[^\]]*\]/i,
  /\b(?:TODO|TBD|PLACEHOLDER|ЗАПОЛНИТЬ)\b/i,
  /<[^>]*встав[^>]*>/i,
];

function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function resolveLanes(lanes: string[] | undefined): string[] {
  if (lanes === undefined) return [...DEFAULT_LANES];
  if (lanes.length === 0) {
    throw new ReviewRoundError("invalid_lanes", "lanes must not be empty");
  }
  for (const lane of lanes) {
    if (!CANONICAL_LANES.includes(lane)) {
      throw new ReviewRoundError(
        "unknown_lane",
        `lane ${lane} is not canonical; allowed: ${CANONICAL_LANES.join(", ")}`,
      );
    }
  }
  return [...lanes];
}

/** Reads a regular file; refuses symlinks and non-regular entries. */
function readRegularFile(abs: string, missingReason: string, label: string): Buffer {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(abs);
  } catch {
    throw new ReviewRoundError(missingReason, `${label} does not exist: ${abs}`);
  }
  if (stat.isSymbolicLink()) {
    throw new ReviewRoundError("symlink_not_allowed", `${label} is a symlink: ${abs}`);
  }
  if (!stat.isFile()) {
    throw new ReviewRoundError("not_a_regular_file", `${label} is not a regular file: ${abs}`);
  }
  return fs.readFileSync(abs);
}

/** Recursive collection of a non-git baseline directory; no symlink is followed. */
function collectBaselineCopies(sourceRoot: string): InputCopy[] {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(sourceRoot);
  } catch {
    throw new ReviewRoundError("method_baseline_not_found", `method baseline does not exist: ${sourceRoot}`);
  }
  if (rootStat.isSymbolicLink()) {
    throw new ReviewRoundError("symlink_not_allowed", `method baseline is a symlink: ${sourceRoot}`);
  }
  if (!rootStat.isDirectory()) {
    throw new ReviewRoundError("method_baseline_not_directory", `method baseline is not a directory: ${sourceRoot}`);
  }

  const copies: InputCopy[] = [];
  const walk = (dir: string, prefix: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => compareUtf8(a.name, b.name));
    for (const entry of entries) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        throw new ReviewRoundError("symlink_not_allowed", `method baseline entry is a symlink: ${rel}`);
      }
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        copies.push({ rel: `inputs/method/${rel}`, bytes: fs.readFileSync(path.join(dir, entry.name)) });
      } else {
        throw new ReviewRoundError("not_a_regular_file", `method baseline entry is not a regular file: ${rel}`);
      }
    }
  };
  walk(sourceRoot, "");
  return copies;
}

/** The frozen diff (git) or manifest (non-git `--paths`) pinned by the revision. */
function collectFrozenCopies(reviewDir: string, revision: Revision): InputCopy[] {
  const copies: InputCopy[] = [];
  if (revision.diffSha256 !== undefined) {
    copies.push({
      rel: "inputs/diff.txt",
      bytes: readRegularFile(path.join(reviewDir, "diff.txt"), "frozen_artifact_missing", "diff.txt"),
    });
  }
  if (revision.manifestSha256 !== undefined) {
    copies.push({
      rel: "inputs/manifest.json",
      bytes: readRegularFile(path.join(reviewDir, "manifest.json"), "frozen_artifact_missing", "manifest.json"),
    });
  }
  if (copies.length === 0) {
    throw new ReviewRoundError("frozen_artifact_missing", "revision.json pins neither diff.txt nor manifest.json");
  }
  return copies;
}

/**
 * Existing `inputs/` may only contain files this run is about to write (plus
 * directories on the way there); anything else is foreign. Symlinks are
 * refused wherever they are.
 */
function refuseForeignInputs(inputsDir: string, allowed: ReadonlySet<string>): void {
  if (!fs.existsSync(inputsDir)) return;
  const walk = (dir: string, prefix: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => compareUtf8(a.name, b.name));
    for (const entry of entries) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const fullRel = `inputs/${rel}`;
      if (entry.isSymbolicLink()) {
        throw new ReviewRoundError("symlink_not_allowed", `inputs/ entry is a symlink: ${rel}`);
      }
      if (entry.isDirectory()) {
        const isPrefix = [...allowed].some((allowedPath) => allowedPath.startsWith(`${fullRel}/`));
        if (!isPrefix) {
          throw new ReviewRoundError("foreign_input", `unexpected directory in inputs/: ${rel}`);
        }
        walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        if (!allowed.has(fullRel)) {
          throw new ReviewRoundError("foreign_input", `unexpected file in inputs/: ${rel}`);
        }
      } else {
        throw new ReviewRoundError("not_a_regular_file", `inputs/ entry is not a regular file: ${rel}`);
      }
    }
  };
  walk(inputsDir, "");
}

/**
 * A `оспорено` line must carry evidence after the arrow (DESIGN:90 — a finding
 * is disputed only with evidence). Checks the original line returned by the
 * closure parser; the bare `- lane#1: оспорено` is refused.
 */
function disputedHasEvidence(raw: string): boolean {
  const colon = raw.indexOf(":");
  if (colon < 0) return false;
  const arrow = raw.indexOf("→", colon + 1);
  if (arrow < 0) return false;
  return raw.slice(arrow + 1).trim().length > 0;
}

/**
 * Closure requirement for rounds N > 1 (SPEC "packet"): the previous round's
 * `receipt.json`, the `## Закрытие замечаний` section, the result file of
 * every receipt lane and coverage of every finding. Round 1 has no previous
 * round, so no receipt and no section are required.
 */
function requireClosure(taskDir: string, round: number, packetText: string): void {
  const previousDir = path.join(taskDir, `review-r${round - 1}`);
  const receiptFile = path.join(previousDir, "receipt.json");

  let receipt: Receipt | undefined;
  if (fs.existsSync(receiptFile)) {
    try {
      receipt = JSON.parse(fs.readFileSync(receiptFile, "utf-8")) as Receipt;
    } catch {
      throw new ReviewRoundError("invalid_receipt_file", `${receiptFile} is not valid JSON`);
    }
  }

  const closure = parseClosureSection(packetText);

  // Every lane of the receipt must carry a result file: the findings of all
  // lanes go into the coverage check (closes the C2 verifier minor finding —
  // a receipt lane without `<lane>.json` used to drop out of `required`).
  const laneResults: LaneResult[] = [];
  for (const lane of receipt?.lanes ?? []) {
    const laneFile = path.join(previousDir, `${lane}.json`);
    if (!fs.existsSync(laneFile)) {
      throw new ReviewRoundError(
        "lane_result_missing",
        `${laneFile} is required for every lane of receipt.lanes`,
      );
    }
    try {
      laneResults.push(JSON.parse(fs.readFileSync(laneFile, "utf-8")) as LaneResult);
    } catch {
      throw new ReviewRoundError("invalid_lane_result", `${laneFile} is not valid JSON`);
    }
  }

  // C2 coverage: missing_receipt / round_gap / receipt_lanes_mismatch /
  // closure_incomplete.
  checkClosureCoverage({ round, receipt, laneResults, closure });

  for (const entry of closure) {
    if (entry.form === "disputed" && !disputedHasEvidence(entry.raw)) {
      throw new ReviewRoundError(
        "disputed_without_evidence",
        `disputed closure line must carry evidence after the arrow: ${entry.raw}`,
      );
    }
  }
}

/**
 * Pins the round's packet. Refusals, in order: missing or invalid
 * `revision.json`, an existing `packet.json` (`packet_already_pinned`), an
 * invalid lane set, a missing/symlinked packet file, unfilled placeholders
 * (the four SPEC regexes), an owner decision absent verbatim from the packet,
 * the closure requirement for rounds > 1, foreign files or symlinks in
 * `inputs/`, and a missing frozen diff/manifest. On success it copies the
 * packet canonically to `review-rN/packet.md`, writes fresh `0400` files into
 * `inputs/` (never reusing existing ones), creates `scratch/` and writes
 * `packet.json`.
 */
export function packet(options: PacketOptions): PinnedPacket {
  validateReviewRound(options.round);

  const taskDir = path.resolve(options.taskDir);
  const reviewDir = path.join(taskDir, `review-r${options.round}`);
  const revisionFile = path.join(reviewDir, "revision.json");
  const packetJsonFile = path.join(reviewDir, "packet.json");

  if (!fs.existsSync(revisionFile)) {
    throw new ReviewRoundError(
      "revision_missing",
      `${revisionFile} does not exist; run freeze for round ${options.round} first`,
    );
  }
  const revisionBytes = fs.readFileSync(revisionFile);
  let revision: Revision;
  try {
    revision = JSON.parse(revisionBytes.toString("utf-8")) as Revision;
  } catch {
    throw new ReviewRoundError("invalid_revision_file", `${revisionFile} is not valid JSON`);
  }

  if (fs.existsSync(packetJsonFile)) {
    throw new ReviewRoundError(
      "packet_already_pinned",
      `${packetJsonFile} already exists; a pinned packet is not regenerated`,
    );
  }

  const lanes = resolveLanes(options.lanes);

  const packetFile = path.resolve(options.file);
  const packetBytes = readRegularFile(packetFile, "packet_file_missing", "packet file");
  const packetText = packetBytes.toString("utf-8");

  for (const pattern of PLACEHOLDER_PATTERNS) {
    const match = pattern.exec(packetText);
    if (match !== null) {
      throw new ReviewRoundError(
        "packet_placeholder",
        `unfilled placeholder ${JSON.stringify(match[0])} in ${options.file}`,
      );
    }
  }

  if (revision.ownerContinue !== undefined && !packetText.includes(revision.ownerContinue)) {
    throw new ReviewRoundError(
      "owner_continue_missing",
      `owner decision is not present verbatim in ${options.file}`,
    );
  }

  if (options.round > 1) {
    requireClosure(taskDir, options.round, packetText);
  }

  const methodCopies =
    options.methodBaseline !== undefined
      ? collectBaselineCopies(path.resolve(options.methodBaseline))
      : [{ rel: "inputs/method.md", bytes: packetBytes }];
  const inputs = [...methodCopies, ...collectFrozenCopies(reviewDir, revision)];
  inputs.sort((a, b) => compareUtf8(a.rel, b.rel));

  refuseForeignInputs(path.join(reviewDir, "inputs"), new Set(inputs.map((input) => input.rel)));

  const inputsDir = path.join(reviewDir, "inputs");
  fs.mkdirSync(inputsDir, { recursive: true });
  for (const input of inputs) {
    const dest = path.join(reviewDir, input.rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.rmSync(dest, { force: true }); // no reuse of existing files
    fs.writeFileSync(dest, input.bytes);
    fs.chmodSync(dest, 0o400);
  }

  const canonicalPacketFile = path.join(reviewDir, "packet.md");
  fs.rmSync(canonicalPacketFile, { force: true });
  fs.writeFileSync(canonicalPacketFile, packetBytes);

  fs.mkdirSync(path.join(reviewDir, "scratch"), { recursive: true });

  const pinned: PinnedPacket = {
    packetSha256: sha256(packetBytes),
    revisionSha256: sha256(revisionBytes),
    lanes,
    inputs: inputs.map((input) => ({ path: input.rel, sha256: sha256(input.bytes), mode: "0400" })),
  };
  fs.writeFileSync(packetJsonFile, canonicalJson(pinned));
  return pinned;
}