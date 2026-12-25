import fs from "node:fs";
import path from "node:path";

import {
  ReviewRoundError,
  canonicalJson,
  sha256,
  snapshotRevision,
  validateReviewRound,
} from "./review-round.ts";
import type { Revision, RevisionSnapshot } from "./review-round.ts";
import type { PinnedPacket, PinnedPacketInput } from "./review-round-packet.ts";

/**
 * The `verify` command of the review round (SPEC "verify"): re-checks the
 * pinned packet against the current target and the pinned revision before
 * dispatch. The revision is split into two independent checks —
 * `revision_file_unchanged` (sha256 of the `revision.json` bytes, including
 * `frozenAt`) and `revision_target_unchanged` (recompute of head/scope/
 * diffSha256/manifestSha256/ownerContinue through the shared `snapshotRevision`;
 * `frozenAt` is not recomputed). Any failed check writes `verify.json` and
 * refuses with a `ReviewRoundError` — fail-closed, stop until dispatch.
 */

export type VerifyCheckName =
  | "packet_unchanged"
  | "revision_file_unchanged"
  | "revision_target_unchanged"
  | "inputs_unchanged"
  | "deliver_unchanged";

/** Report order: the five checks of SPEC "verify". */
export const VERIFY_CHECK_NAMES: readonly VerifyCheckName[] = [
  "packet_unchanged",
  "revision_file_unchanged",
  "revision_target_unchanged",
  "inputs_unchanged",
  "deliver_unchanged",
];

export interface VerifyCheckResult {
  name: VerifyCheckName;
  ok: boolean;
  /** Machine-readable refusal reason; present only when `ok` is false. */
  reason?: string;
  /** Human-readable detail; present only when `ok` is false. */
  detail?: string;
}

/** `<task-dir>/review-rN/verify.json` — diagnostic report, not a source of truth. */
export interface VerifyReport {
  ok: boolean;
  checks: VerifyCheckResult[];
  failures: VerifyCheckResult[];
}

export interface VerifyOptions {
  taskDir: string;
  round: number;
  /** `--head <sha>`: caller-provided HEAD, compared against the revision. */
  head?: string;
  /** `--diff-file <path>`: caller-provided diff bytes, hashed against the revision. */
  diffFile?: string;
  /** `--paths p1,p2,...`: explicit scope; non-git falls back to `revision.paths`. */
  paths?: string[];
}

type FailFn = (reason: string, detail: string) => void;

function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function validatePinnedPacket(packet: PinnedPacket): void {
  if (
    typeof packet.packetSha256 !== "string" ||
    typeof packet.revisionSha256 !== "string" ||
    !Array.isArray(packet.inputs)
  ) {
    throw new ReviewRoundError(
      "invalid_packet_file",
      "packet.json is missing packetSha256, revisionSha256 or inputs",
    );
  }
}

/** `packet_unchanged`: sha256 of `packet.md` must equal `packet.json.packetSha256`. */
function checkPacketUnchanged(reviewDir: string, packet: PinnedPacket, fail: FailFn): void {
  const packetFile = path.join(reviewDir, "packet.md");
  if (!fs.existsSync(packetFile)) {
    fail("packet_missing", `${packetFile} does not exist`);
    return;
  }
  const actual = sha256(fs.readFileSync(packetFile));
  if (actual !== packet.packetSha256) {
    fail("packet_changed", `${packetFile} bytes differ from packet.json.packetSha256`);
  }
}

/**
 * `revision_file_unchanged`: sha256 of the whole `revision.json` bytes must
 * equal `packet.json.revisionSha256` — `frozenAt` included.
 */
function checkRevisionFileUnchanged(
  revisionFile: string,
  revisionBytes: Buffer,
  packet: PinnedPacket,
  fail: FailFn,
): void {
  const actual = sha256(revisionBytes);
  if (actual !== packet.revisionSha256) {
    fail(
      "revision_file_changed",
      `${revisionFile} bytes differ from packet.json.revisionSha256 (frozenAt included)`,
    );
  }
}

/**
 * `revision_target_unchanged`: recompute the revision against `target` through
 * the shared `snapshotRevision` and compare every field except `frozenAt`
 * (non-git: the saved `manifestRoot`/`paths` or `--paths`). `--head`/`--diff-file`
 * compare the caller-provided bytes against the revision fields.
 */
function checkRevisionTargetUnchanged(
  taskDir: string,
  revision: Revision,
  options: VerifyOptions,
  fail: FailFn,
): void {
  if (options.head !== undefined && revision.head !== options.head) {
    fail(
      "head_mismatch",
      `--head ${options.head} does not match revision.json head ${revision.head ?? "(none)"}`,
    );
  }

  if (options.diffFile !== undefined) {
    const diffFile = path.resolve(options.diffFile);
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(diffFile);
    } catch {
      fail("diff_file_missing", `--diff-file does not exist: ${diffFile}`);
    }
    if (stat !== undefined) {
      if (stat.isSymbolicLink()) {
        fail("symlink_not_allowed", `--diff-file is a symlink: ${diffFile}`);
      } else if (!stat.isFile()) {
        fail("not_a_regular_file", `--diff-file is not a regular file: ${diffFile}`);
      } else if (sha256(fs.readFileSync(diffFile)) !== revision.diffSha256) {
        fail("diff_file_mismatch", `--diff-file bytes differ from revision.json diffSha256`);
      }
    }
  }

  let snapshot: RevisionSnapshot | undefined;
  try {
    snapshot = snapshotRevision({
      taskDir,
      round: options.round,
      target: revision.target,
      // Non-git: the saved paths, unless `--paths` overrides them.
      paths: options.paths ?? revision.paths,
      // The owner decision is pinned, not derived from the target.
      ownerContinue: revision.ownerContinue,
    });
  } catch (err) {
    if (!(err instanceof ReviewRoundError)) throw err;
    fail(err.reason, `revision target cannot be recomputed: ${err.message}`);
  }
  if (snapshot === undefined) return;

  const mismatches: string[] = [];
  if (revision.head !== snapshot.head) mismatches.push(`head (${revision.head} vs ${snapshot.head})`);
  if (JSON.stringify(revision.scope) !== JSON.stringify(snapshot.scope)) mismatches.push("scope");
  if (revision.diffSha256 !== snapshot.diffSha256) mismatches.push("diffSha256");
  if (revision.manifestSha256 !== snapshot.manifestSha256) mismatches.push("manifestSha256");
  if (revision.manifestRoot !== snapshot.manifestRoot) mismatches.push("manifestRoot");
  if (JSON.stringify(revision.paths) !== JSON.stringify(snapshot.paths)) mismatches.push("paths");
  if (revision.ownerContinue !== snapshot.ownerContinue) mismatches.push("ownerContinue");
  if (mismatches.length > 0) {
    fail(
      "revision_target_changed",
      `recomputed revision differs from revision.json: ${mismatches.join(", ")}`,
    );
  }
}

/**
 * `inputs_unchanged`: the exact set of files pinned by `packet.json.inputs`,
 * each a regular file (no symlinks) whose sha256 and mode still match. A
 * permission discrepancy is reported as `input_mode_changed`; rights are never
 * restored (SPEC "Durable-политика").
 */
function checkInputsUnchanged(reviewDir: string, packet: PinnedPacket, fail: FailFn): void {
  const expected = new Map<string, PinnedPacketInput>();
  for (const input of packet.inputs) {
    expected.set(input.path, input);
  }

  const inputsDir = path.join(reviewDir, "inputs");
  const seen = new Set<string>();
  if (fs.existsSync(inputsDir)) {
    const walk = (dir: string, prefix: string): void => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      entries.sort((a, b) => compareUtf8(a.name, b.name));
      for (const entry of entries) {
        const rel = `${prefix}/${entry.name}`; // relative to reviewDir, posix
        if (entry.isSymbolicLink()) {
          seen.add(rel);
          fail("symlink_not_allowed", `inputs/ entry is a symlink: ${rel}`);
          continue;
        }
        if (entry.isDirectory()) {
          const isPrefix = [...expected.keys()].some((p) => p.startsWith(`${rel}/`));
          if (isPrefix) walk(path.join(dir, entry.name), rel);
          else fail("foreign_input", `unexpected directory in inputs/: ${rel}`);
          continue;
        }
        seen.add(rel);
        const input = expected.get(rel);
        if (input === undefined) {
          fail("foreign_input", `unexpected file in inputs/: ${rel}`);
          continue;
        }
        if (!entry.isFile()) {
          fail("not_a_regular_file", `inputs/ entry is not a regular file: ${rel}`);
          continue;
        }
        const abs = path.join(dir, entry.name);
        if (sha256(fs.readFileSync(abs)) !== input.sha256) {
          fail("input_changed", `inputs/ entry ${rel} bytes differ from packet.json`);
        }
        const actualMode = fs.statSync(abs).mode & 0o777;
        const pinnedMode = Number.parseInt(input.mode, 8);
        if (Number.isNaN(pinnedMode) || actualMode !== pinnedMode) {
          fail("input_mode_changed", `inputs/ entry ${rel} mode ${actualMode.toString(8)} differs from pinned ${input.mode}`);
        }
      }
    };
    walk(inputsDir, "inputs");
  }

  for (const rel of expected.keys()) {
    if (!seen.has(rel)) {
      fail("input_missing", `pinned input ${rel} is missing`);
    }
  }
}

/** `deliver_unchanged`: the first release pins the absence of `deliver`. */
function checkDeliverUnchanged(revision: object, fail: FailFn): void {
  if (Object.prototype.hasOwnProperty.call(revision, "deliver")) {
    fail("deliver_present", "revision.json carries a deliver field; the first release pins its absence");
  }
}

/**
 * Verifies the pinned round. Prerequisite refusals (no `revision.json`, no
 * `packet.json`) throw before any check runs. Otherwise all five checks run
 * independently, `verify.json` is written with `{ok, checks, failures}`, and
 * any failure throws `ReviewRoundError("verify_failed")` — stop until dispatch.
 */
export function verify(options: VerifyOptions): VerifyReport {
  validateReviewRound(options.round);

  const taskDir = path.resolve(options.taskDir);
  const reviewDir = path.join(taskDir, `review-r${options.round}`);
  const revisionFile = path.join(reviewDir, "revision.json");
  const packetJsonFile = path.join(reviewDir, "packet.json");

  if (!fs.existsSync(revisionFile)) {
    throw new ReviewRoundError("revision_missing", `${revisionFile} does not exist`);
  }
  const revisionBytes = fs.readFileSync(revisionFile);
  let revision: Revision;
  try {
    revision = JSON.parse(revisionBytes.toString("utf-8")) as Revision;
  } catch {
    throw new ReviewRoundError("invalid_revision_file", `${revisionFile} is not valid JSON`);
  }

  if (!fs.existsSync(packetJsonFile)) {
    throw new ReviewRoundError(
      "packet_json_missing",
      `${packetJsonFile} does not exist; run packet for round ${options.round} first`,
    );
  }
  let packet: PinnedPacket;
  try {
    packet = JSON.parse(fs.readFileSync(packetJsonFile, "utf-8")) as PinnedPacket;
  } catch {
    throw new ReviewRoundError("invalid_packet_file", `${packetJsonFile} is not valid JSON`);
  }
  validatePinnedPacket(packet);

  const results: VerifyCheckResult[] = VERIFY_CHECK_NAMES.map((name) => ({ name, ok: true }));
  const byName = new Map(results.map((result) => [result.name, result]));
  const failures: VerifyCheckResult[] = [];
  const failFor =
    (name: VerifyCheckName): FailFn =>
    (reason, detail) => {
      const result = byName.get(name);
      if (result !== undefined) {
        result.ok = false;
        result.reason = reason;
        result.detail = detail;
      }
      failures.push({ name, ok: false, reason, detail });
    };

  checkPacketUnchanged(reviewDir, packet, failFor("packet_unchanged"));
  checkRevisionFileUnchanged(revisionFile, revisionBytes, packet, failFor("revision_file_unchanged"));
  checkRevisionTargetUnchanged(taskDir, revision, options, failFor("revision_target_unchanged"));
  checkInputsUnchanged(reviewDir, packet, failFor("inputs_unchanged"));
  checkDeliverUnchanged(revision, failFor("deliver_unchanged"));

  const report: VerifyReport = {
    ok: failures.length === 0,
    checks: results,
    failures,
  };
  fs.writeFileSync(path.join(reviewDir, "verify.json"), canonicalJson(report));

  if (!report.ok) {
    throw new ReviewRoundError(
      "verify_failed",
      `verify failed: ${failures.map((failure) => `${failure.name} (${failure.reason})`).join(", ")}`,
    );
  }
  return report;
}