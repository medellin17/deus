import assert from "node:assert";
import { describe, it } from "node:test";

import {
  pruneEntryKey,
  selectPruneCandidates,
  type PruneEntry,
  type PruneKind,
  type SelectPruneCandidatesInput,
  type SelectPruneCandidatesResult,
} from "../../v2/prune.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 1_700_000_000_000;
const THRESHOLD = 30 * DAY_MS;
const OLD = NOW - THRESHOLD - 1000;
const YOUNG = NOW - 1000;

interface RunOverrides {
  thresholdMs?: number;
  nowTs?: number;
  liveKeys?: ReadonlySet<string>;
  mergedBranches?: ReadonlySet<string>;
  sourcesOk?: boolean;
}

function run(entries: readonly PruneEntry[], overrides: RunOverrides = {}): SelectPruneCandidatesResult {
  const input: SelectPruneCandidatesInput = {
    thresholdMs: THRESHOLD,
    nowTs: NOW,
    entries,
    liveKeys: overrides.liveKeys ?? new Set(),
    mergedBranches: overrides.mergedBranches ?? new Set(),
    sourcesOk: overrides.sourcesOk ?? true,
    ...overrides,
  };
  return selectPruneCandidates(input);
}

function worktree(id: string, basisTs?: number): PruneEntry {
  return { kind: "worktree", id, basisTs };
}

function branch(id: string, basisTs?: number): PruneEntry {
  return { kind: "branch", id, basisTs };
}

function liveKey(kind: PruneKind, id: string): string {
  return pruneEntryKey(kind, id);
}

void describe("prune selector: candidates and protected", () => {
  void it("old dead worktree is a candidate", () => {
    const result = run([worktree("/repo/.deus/worktrees/t-old", OLD)]);

    assert.deepEqual(result.candidates, [
      {
        kind: "worktree",
        id: "/repo/.deus/worktrees/t-old",
        basisTs: OLD,
        ageMs: NOW - OLD,
        reason: "old",
      },
    ]);
    assert.deepEqual(result.protected, []);
    assert.deepEqual(result.skipped, []);
  });

  void it("old live worktree is protected, not a candidate", () => {
    const id = "/repo/.deus/worktrees/t-live";
    const result = run([worktree(id, OLD)], {
      liveKeys: new Set([liveKey("worktree", id)]),
    });

    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.protected, [
      { kind: "worktree", id, basisTs: OLD, ageMs: NOW - OLD, reason: "live" },
    ]);
    assert.deepEqual(result.skipped, []);
  });

  void it("live key of one kind does not protect the other kind", () => {
    const result = run(
      [worktree("deus/shared", OLD), branch("deus/shared", OLD)],
      {
        liveKeys: new Set([liveKey("branch", "deus/shared")]),
        mergedBranches: new Set(["deus/shared"]),
      },
    );

    // The branch is live; the worktree with the same raw id is not.
    assert.deepEqual(
      result.candidates.map((c) => `${c.kind}:${c.id}`),
      ["worktree:deus/shared"],
    );
    assert.deepEqual(
      result.protected.map((p) => `${p.kind}:${p.id}`),
      ["branch:deus/shared"],
    );
    assert.deepEqual(result.skipped, []);
  });

  void it("old merged deus branch is a candidate", () => {
    const result = run([branch("deus/t-done", OLD)], {
      mergedBranches: new Set(["deus/t-done"]),
    });

    assert.deepEqual(result.candidates, [
      { kind: "branch", id: "deus/t-done", basisTs: OLD, ageMs: NOW - OLD, reason: "old" },
    ]);
    assert.deepEqual(result.protected, []);
    assert.deepEqual(result.skipped, []);
  });

  void it("old live merged deus branch is protected", () => {
    const result = run([branch("deus/t-live", OLD)], {
      liveKeys: new Set([liveKey("branch", "deus/t-live")]),
      mergedBranches: new Set(["deus/t-live"]),
    });

    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.protected, [
      { kind: "branch", id: "deus/t-live", basisTs: OLD, ageMs: NOW - OLD, reason: "live" },
    ]);
    assert.deepEqual(result.skipped, []);
  });
});

void describe("prune selector: skipped", () => {
  void it("old unmerged deus branch is skipped, never a candidate", () => {
    const result = run([branch("deus/t-wip", OLD)], {
      mergedBranches: new Set(),
    });

    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.protected, []);
    assert.deepEqual(result.skipped, [
      { kind: "branch", id: "deus/t-wip", basisTs: OLD, ageMs: NOW - OLD, reason: "unmerged" },
    ]);
  });

  void it("non-deus branch is not a candidate, even when old, dead and merged", () => {
    const result = run([branch("feature/something", OLD)], {
      mergedBranches: new Set(["feature/something"]),
    });

    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.protected, []);
    assert.deepEqual(result.skipped, [
      {
        kind: "branch",
        id: "feature/something",
        basisTs: OLD,
        ageMs: NOW - OLD,
        reason: "not-deus-branch",
      },
    ]);
  });

  void it("future basis is skipped with invalid-basis", () => {
    const result = run([worktree("/repo/.deus/worktrees/t-future", NOW + 1)], {
      mergedBranches: new Set(),
    });

    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.protected, []);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0]?.reason, "invalid-basis");
    assert.equal(result.skipped[0]?.basisTs, NOW + 1);
  });

  void it("NaN and missing bases are skipped with invalid-basis", () => {
    const result = run([
      worktree("/repo/.deus/worktrees/t-nan", Number.NaN),
      branch("deus/t-missing"),
    ]);

    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.protected, []);
    assert.deepEqual(
      result.skipped.map((s) => `${s.id}:${s.reason}`),
      [
        "/repo/.deus/worktrees/t-nan:invalid-basis",
        "deus/t-missing:invalid-basis",
      ],
    );
  });

  void it("sourcesOk=false yields no candidates and every entry skipped(source-error)", () => {
    const entries: PruneEntry[] = [
      worktree("/repo/.deus/worktrees/t-old", OLD),
      worktree("/repo/.deus/worktrees/t-live", OLD),
      branch("deus/t-done", OLD),
      worktree("/repo/.deus/worktrees/t-young", YOUNG),
      branch("deus/t-nobasis"),
    ];
    const result = run(entries, {
      sourcesOk: false,
      liveKeys: new Set([liveKey("worktree", "/repo/.deus/worktrees/t-live")]),
      mergedBranches: new Set(["deus/t-done"]),
    });

    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.protected, []);
    assert.equal(result.skipped.length, entries.length);
    assert.deepEqual(
      result.skipped.map((s) => s.reason),
      entries.map(() => "source-error"),
    );
    assert.deepEqual(
      result.skipped.map((s) => s.id),
      entries.map((e) => e.id),
    );
  });
});

void describe("prune selector: age gate", () => {
  void it("young entries are absent from every bucket, live or not", () => {
    const result = run(
      [worktree("/repo/.deus/worktrees/t-young", YOUNG), branch("deus/t-young", YOUNG)],
      {
        liveKeys: new Set([liveKey("worktree", "/repo/.deus/worktrees/t-young")]),
        mergedBranches: new Set(["deus/t-young"]),
      },
    );

    assert.deepEqual(result, { candidates: [], protected: [], skipped: [] });
  });

  void it("age exactly at the threshold is not a candidate", () => {
    const basisTs = NOW - THRESHOLD;
    const result = run([worktree("/repo/.deus/worktrees/t-edge", basisTs)]);

    assert.deepEqual(result, { candidates: [], protected: [], skipped: [] });
  });

  void it("one millisecond past the threshold is a candidate", () => {
    const basisTs = NOW - THRESHOLD - 1;
    const result = run([worktree("/repo/.deus/worktrees/t-edge", basisTs)]);

    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0]?.ageMs, THRESHOLD + 1);
    assert.deepEqual(result.protected, []);
    assert.deepEqual(result.skipped, []);
  });
});

void describe("prune selector: live key format", () => {
  void it("keys are kind-namespaced as <kind>:<id>", () => {
    assert.equal(pruneEntryKey("worktree", "/repo/.deus/worktrees/t-1"), "worktree:/repo/.deus/worktrees/t-1");
    assert.equal(pruneEntryKey("branch", "deus/t-1"), "branch:deus/t-1");
  });
});
