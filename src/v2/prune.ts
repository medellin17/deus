/**
 * Pure candidate selector for `--prune` (pilot, card I1): the heart of the
 * retention rules as a function of a snapshot, with no I/O at all.
 *
 * Enumeration (git/board reads) and deletion live on the edges in later
 * cards; adapters build a {@link SelectPruneCandidatesInput} snapshot and
 * this module only classifies it:
 *
 *   candidate  ⇔  valid basis ∧ age > threshold (strictly; exactly at the
 *                 threshold is not a candidate) ∧ not live ∧, for branches,
 *                 `deus/*` ∧ merged into the base branch
 *   protected  ⇔  old enough, valid basis, but live (never deletable)
 *   skipped    ⇔  source error / invalid basis / unusable branch state
 *   absent     ⇔  younger than (or exactly at) the threshold: not old
 *                 enough to classify at all, live or not
 *
 * Fail-closed: when `sourcesOk` is false (any liveness source errored while
 * the snapshot was built) there are no candidates and no protected entries —
 * every snapshot entry is `skipped` with reason `source-error`. An invalid
 * basis (missing, NaN/non-finite, negative, or in the future) is likewise
 * never a candidate: `skipped` with reason `invalid-basis`.
 *
 * All timestamps are milliseconds: `basisTs` and `nowTs` are epoch ms on the
 * same clock, `thresholdMs` is a duration. Basis computation itself (worktree
 * walk, committer date) belongs to the enumeration adapter (card I2); the
 * selector only validates what it is given.
 */

export type PruneKind = "worktree" | "branch";

/** One enumerated artifact in the snapshot handed to the selector. */
export interface PruneEntry {
  kind: PruneKind;
  /**
   * Stable identity of the artifact: worktree path for worktrees, branch
   * name for branches. Together with `kind` it forms the live-key (see
   * {@link pruneEntryKey}) and ends up in dry-run listings.
   */
  id: string;
  /**
   * Age basis timestamp (epoch ms), computed by the enumeration adapter.
   * Missing/invalid/future values classify the entry as
   * `skipped(invalid-basis)`, never as a candidate.
   */
  basisTs?: number;
}

export interface SelectPruneCandidatesInput {
  /** Minimum age in ms; a candidate must be strictly older than this. */
  thresholdMs: number;
  /** Snapshot time (epoch ms); the same clock as every `basisTs`. */
  nowTs: number;
  /** Enumerated worktrees and branches. Ids are assumed unique per kind. */
  entries: readonly PruneEntry[];
  /**
   * Keys of live artifacts in {@link pruneEntryKey} format
   * (`"<kind>:<id>"`): anything referenced by a live task or a dependency
   * of one. Built by the enumeration adapter from the board/git checklist.
   */
  liveKeys: ReadonlySet<string>;
  /** Branch names already merged into the base branch (adapter-computed). */
  mergedBranches: ReadonlySet<string>;
  /**
   * False when any liveness source failed while building the snapshot.
   * Fail-closed: no candidates, every entry `skipped(source-error)`.
   */
  sourcesOk: boolean;
}

export interface PruneCandidate {
  kind: PruneKind;
  id: string;
  basisTs: number;
  ageMs: number;
  reason: "old";
}

export interface PruneProtected {
  kind: PruneKind;
  id: string;
  basisTs: number;
  ageMs: number;
  reason: "live";
}

export type PruneSkipReason =
  | "source-error"
  | "invalid-basis"
  | "unmerged"
  | "not-deus-branch";

export interface PruneSkipped {
  kind: PruneKind;
  id: string;
  /** Echoed as given; may be missing/NaN for `invalid-basis` entries. */
  basisTs?: number;
  /** Present only when the basis was valid enough to compute an age. */
  ageMs?: number;
  reason: PruneSkipReason;
}

export interface SelectPruneCandidatesResult {
  candidates: PruneCandidate[];
  protected: PruneProtected[];
  skipped: PruneSkipped[];
}

/** Live-set key for an entry: the one place the key format is defined. */
export function pruneEntryKey(kind: PruneKind, id: string): string {
  return `${kind}:${id}`;
}

function isValidBasis(basisTs: number | undefined, nowTs: number): basisTs is number {
  return (
    typeof basisTs === "number" &&
    Number.isFinite(basisTs) &&
    basisTs >= 0 &&
    basisTs <= nowTs
  );
}

/**
 * Classifies a prune snapshot. Pure: no I/O, no mutation of the input, no
 * deletions — callers (CLI, later adapters) consume the three buckets.
 *
 * Classification order per entry: source gate (all entries) → invalid basis
 * → age gate (absent) → live (protected) → branch scope (`deus/*`) →
 * merged → candidate.
 */
export function selectPruneCandidates(
  input: SelectPruneCandidatesInput,
): SelectPruneCandidatesResult {
  const { thresholdMs, nowTs, entries, liveKeys, mergedBranches, sourcesOk } = input;
  const candidates: PruneCandidate[] = [];
  const protectedEntries: PruneProtected[] = [];
  const skipped: PruneSkipped[] = [];

  if (!sourcesOk) {
    for (const entry of entries) {
      skipped.push({
        kind: entry.kind,
        id: entry.id,
        basisTs: entry.basisTs,
        reason: "source-error",
      });
    }
    return { candidates, protected: protectedEntries, skipped };
  }

  for (const entry of entries) {
    if (!isValidBasis(entry.basisTs, nowTs)) {
      skipped.push({
        kind: entry.kind,
        id: entry.id,
        basisTs: entry.basisTs,
        reason: "invalid-basis",
      });
      continue;
    }

    const ageMs = nowTs - entry.basisTs;
    if (ageMs <= thresholdMs) {
      // Too young to consider — including exactly at the threshold.
      continue;
    }

    if (liveKeys.has(pruneEntryKey(entry.kind, entry.id))) {
      protectedEntries.push({
        kind: entry.kind,
        id: entry.id,
        basisTs: entry.basisTs,
        ageMs,
        reason: "live",
      });
      continue;
    }

    if (entry.kind === "branch") {
      if (!entry.id.startsWith("deus/")) {
        skipped.push({
          kind: entry.kind,
          id: entry.id,
          basisTs: entry.basisTs,
          ageMs,
          reason: "not-deus-branch",
        });
        continue;
      }
      if (!mergedBranches.has(entry.id)) {
        skipped.push({
          kind: entry.kind,
          id: entry.id,
          basisTs: entry.basisTs,
          ageMs,
          reason: "unmerged",
        });
        continue;
      }
    }

    candidates.push({
      kind: entry.kind,
      id: entry.id,
      basisTs: entry.basisTs,
      ageMs,
      reason: "old",
    });
  }

  return { candidates, protected: protectedEntries, skipped };
}
