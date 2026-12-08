# C9 phase 2b — verification report

Date: 2026-12-08
Base: HEAD `ded3253` + uncommitted C1–C9
Scope: SPEC §3.5.6, §11.3 `(2b)`, S7.5, §6.3, §11.6 `(2b)`, §15; PLAN C9 (~1003–1079)

Verdict: **pass (C9 scope)**
Defect class: **none**

C9 accepted as a card. Phase 2b as a whole is **not** complete: C10–C13 are
unchecked and docs/help (`§11.6 (2b)`) are deferred to C12 by the accepted PLAN.

## 1. Executed checks

| # | Command | Exit | Result |
|---|---|---|---|
| 1 | `node --import tsx --test src/__tests__/v2/cli-board.test.ts src/__tests__/v2/team.test.ts` | 0 | `tests 209, pass 209, fail 0`, 46.1 s; tail contains all C9 tests |
| 2 | `node --import tsx --test src/__tests__/v2/card-stack.test.ts` | 0 | `tests 64, pass 64, fail 0`, 2.6 s |
| 3 | `npm run typecheck` (`tsc --noEmit`) | 0 | no output |
| 4 | `git diff --check` | 0 | no output |
| 5 | `npm test` | 0 | `tests 1061, pass 1061, fail 0`, 147 suites, 54.3 s |

Static evidence:
- `grep cancelled|assertNotCancelled|boardCancelled` in `cli.ts`, `team.ts`,
  `card-stack.ts` → 48 matches; boundaries at `card-stack.ts:1374, 1612, 2004`
  and `team.ts:1273`.
- `writeCard(` outside `card-checkpoint.ts` → none; CLI/team use `updateCard`
  under `withCardLock` (`cli.ts:1661`, `team.ts:778/833/875/913`).

## 2. Acceptance C9

### CLI `--board-task cancel`
- `backlog/blocked/awaiting_spec` as before — PASS: test
  «cancel writes the card cancelled from backlog, blocked and awaiting_spec».
- `claimed` without `stack_run` — PASS: board `cancelled`, `stack_run`
  undefined, no card file created.
- `claimed` with `stack_run` but no card — PASS: board `cancelled`,
  `stack_run` preserved, `.deus` gets no card.
- `claimed` with card — PASS: tombstone `card.status=cancelled` via
  `updateCard`/lock/CAS.
- `review` — PASS: `succeeded → cancelled` (not `succeeded`), `stack_run`
  preserved, `close-report.md` byte-identical before/after.
- `running` owner/lead — PASS: lead cancel exit 0; worker cancel with
  `--board-token` exit 0; both board and card `cancelled`. Non-owner without
  token → exit 1 `not_owner`, board/card stay `running`.
- already `cancelled` — PASS: repeated cancel exit 1, card/board stay
  `cancelled` (no overwrite / no resurrection).
- conflict re-read + warning — code path exists in `cancelCardWithCas`
  (one re-read, then `warnCard`, board already cancelled), but **no test forces
  this conflict**; verified by inspection only (`ГИПОТЕЗА`).
- resume after review-cancel — PASS by contract: board selection excludes
  `cancelled` and `runStackTask` rejects a `cancelled` card
  (`team.ts:1039-1041`); covered by the C8 test «a cancelled card does not
  resume and keeps its worktree», not by a dedicated review-resume test.

### Runner safe boundary
- implement — PASS: `assertNotCancelled` at loop top before persist/session.
- verify — PASS: boundary immediately before the verifier session.
- close — PASS: boundary at loop top before the closing session.
- external finalizer — PASS: `boardCancelled || signal.aborted` check before
  the external-finalizer block; stack never reaches commit/merge in C9.
- cancel before a session — PASS: cancel after `plan-review` → no
  implement/verify/close sessions.
- cancel during implementer session — PASS: usage appended to the cancelled
  card (re-read under lock), status stays `cancelled`, verify/close skipped.
- cancel during closing session — PASS: finalizer skipped, no submit.
- `signal.aborted` — observation: `assertNotCancelled` persists
  `status=interrupted` and returns `interrupted` (team maps to `blocked`), not
  `cancelled/skipped`. SPEC only requires cancel; PLAN wording is looser.
  Not a defect against SPEC.

### Non-regression / contracts
- `flow=session` unchanged — PASS: C9 CLI diff only removes the stack-only
  guard; session cards keep the same `board.cancel` path. `team.ts` C9 hunks
  live in `runStackTask`/helpers; session `runTask` untouched.
- owner/claimToken not weakened — PASS: `board.cancel` still calls
  `assertOwnerIfLive`; non-owner test fails with `not_owner`.
- one writer of `card.json` — PASS: only `card-checkpoint` writes; CLI moved
  from `writeCard` to `updateCard` (lock + CAS).
- no board schema/writer change from C9; `board.ts` diff is only a retry
  `attempt` CASE unrelated to C9.
- read-only `--board` does not create `card.lock` — PASS (new assertion).

## 3. Boundaries

- **C10 not started** — PASS: no `commitWorktree`/`mergeBranch`/`submit`/
  `accept` in `runStackTask`; stack success still returns
  «card succeeded; external submit is stage 2b». `boardCancelled` helper exists
  and is used at the finalizer boundary; only stack branch consumes it.
- PLAN C10/C11/C12 have no `Status: done`; C9 is `[x] done — 2026-12-08`.
- **SPEC/README/invariants unchanged** — PASS: `README.md`,
  `SYSTEM_INVARIANTS.md` untouched (mtimes 2026-12-07), `SPEC.md` untouched
  during C9 (mtime 2026-12-08 00:08 vs C9 files 19:56–20:02). Help/README
  cancel rules are C12 scope per accepted PLAN.

## 4. Not verified / limitations

- CLI CAS-conflict/re-read path is not forced by a test.
- Race «CLI tombstones after the runner has written the post-session state»
  is reasoned by code inspection only; it still cannot create a session or
  merge, but the runner may report `blocked` instead of `cancelled` before the
  CLI tombstone lands.
- No live/paid run (forbidden).
- External commit/merge boundaries cannot be checked because C10 does not
  exist yet — only the pre-finalizer boundary is present.
- §11.6 `(2b)` help/README wording remains open until C12; not a C9 defect but
  blocks phase-level acceptance.

## 5. Recommendation

C9 can be treated as done. Next: C10 (external commit/merge/post-gate/
submit/accept with the same `boardCancelled` + document guards), then C12 docs.
Optionally add a direct CLI cancel CAS-conflict test in C13.
