# Verification report — C11 phase 2a (README + SYSTEM_INVARIANTS C15/C16)

- Task: `2026-12-07-board-phase2`, C11 (docs/invariants), phase 2a
- Baseline: HEAD `9e1a07c` + C1–C11 working tree
- Verified: 2026-12-07
- Scope: docs vs actual 2a behavior. Code/SPEC/PLAN/README not edited.

## Verdict

**fail** (initial pass; superseded by `Re-verify` below)

`Defect class: code`

Runtime code and tests are green; the failure is a documentation defect in
`SYSTEM_INVARIANTS.md` C15: one current-tense invariant still says `spec-ready`
never reads/writes `SPEC.md`, has no hash/approval, and that the approval
checkpoint is "deferred to phase 2". Phase 2a stack cards do exactly the
opposite. This is a docs fix inside C11, not a runtime-code or plan rewrite.

## Commands and evidence

| Check | Command | Exit | Evidence |
|---|---|---|---|
| CLI flags | `node --import tsx src/v2/cli.ts --help 2>&1 \| grep -nE "board-flow\|set-flow\|reset-stack\|spec-ready\|approve"` | 0 | lines 7, 14, 22, 46, 47: `--board-task ... add\|set-flow\|...\|spec-ready\|reset-stack`, `--board-flow <flow> ... session (stack/stack_strict: phase 2c)`, `--approve-spec` |
| Whitespace | `git diff --check` | 0 | no output |
| Typecheck | `npm run typecheck` | 0 | `tsc --noEmit`, no errors |
| Full tests | `npm test` | 0 | `tests 980`, `suites 138`, `pass 980`, `fail 0`, `duration_ms 30449.5` |
| Working tree | `git status --short` | 0 | README, SYSTEM_INVARIANTS, board/cli/store/team + tests; untracked PLAN/SPEC, card-checkpoint/card-stack + their tests |
| Doc grep | `grep -nE "flow\|stack_run\|card\.json\|reset-stack\|spec-ready\|costKnown\|staging" src/v2/README.md` | 0 | 73 matches; v7/flow/card.json/recovery/staging/cost sections present |
| C15/C16 grep | `grep -n "C15\|C16" SYSTEM_INVARIANTS.md` | 0 | C15 at 394, C16 at 424; C16 note at 462 |
| Test references | loop of `grep -rl "<name>" src/__tests__/v2` | 0 | all C15/C16 check names resolved (see below) |

Note: the full test suite is unit/CLI with fake executors; it made no paid or
live OpenCode calls.

## README vs actual code

Confirmed against `src/v2/*.ts`:

- **v7 schema.** `SCHEMA_VERSION=7`; `flow TEXT NOT NULL DEFAULT 'session'
  CHECK(flow IN ('session','stack','stack_strict'))`, `stack_run TEXT NULL`;
  partial `idx_board_tasks_stack_run`; `migrateBoardTasksV7` rebuild with
  explicit column list and `flow='session', stack_run=NULL`; `transaction().immediate()`;
  idempotent via `user_version`; `v > 7` errors; read-only path uses
  `openStoreReadonly` (`store.ts:13,43-45,231-292,363-407,422-428`). README
  612–624 matches.
- **Live CLI.** `--board-flow` only with `add|set-flow`; only `session` accepted;
  `stack|stack_strict` rejected with `invalid_input` before the action
  (`cli.ts:648-659`). README 669–673 matches.
- **`set-flow` / `reset-stack`.** `set-flow` probes read-only, checks a card only
  for the current `stackRun`, then `Board.setFlow`; `reset-stack` probes
  read-only, `Board.resetStack`, prints `status: backlog`, `stack_run: cleared`,
  old card path (`cli.ts:1823-1859`; `board.ts:641-708`). README 671–673,
  687–688, 762–765 matches, with the wording caveat in Findings.
- **Stack `spec-ready`.** Read-only board probe; status guard
  `awaiting_spec|backlog`; `readCard`; `card.flow` match; `approveSpec` confirms
  `Status:`, hashes exact bytes, writes `phase=planning`; `backlog` exact no-op
  writes nothing; then `markSpecReady` (`cli.ts:1716-1766,1779-1810`;
  `card-checkpoint.ts:603-647`). README 680–688, 1244–1248 matches.
- **Session `spec-ready`.** `task.stackRun === undefined` keeps phase-1
  `markSpecReady(id, actor)` only; no card/files (`cli.ts:1812-1819`). README
  682–684 matches.
- **`card.json`.** Path `.deus/runs/<stackRun>/<taskId>/card.json`; fields
  `version/taskId/stackRun/flow/phase/status/attempt/worktree/spec/approval/
  plan/questions/usage/counters`; atomic `tmp → rename`; CAS on SHA-256 of read
  bytes; validation of id/version/flow/phase/status, approval and plan
  requirements, `waiting` only in `awaiting_spec`, `succeeded` only in `closing`
  (`card-checkpoint.ts:14-60,205-207,283-387,451-537`). README 720–739 matches.
- **Start order.** Guard → claim → worktree → `start` → `stackRun =
  task.stackRun ?? runId` → `attachStackRun` only when `stack_run` is NULL →
  read/init card (`phase=discover, status=running`) → `runCardStack`
  (`team.ts:740-814`). README 741–748 matches.
- **Cross-run.** New run uses `task.stackRun`; no second attach/card; directory
  stays under the old stack run (`team.ts:750-787`). README 746–748 matches.
- **Recovery.** `recoverStackTasks` runs before selection: `awaiting_spec`
  without approval → `Board.awaitSpec`; empty/absent dir with missing card →
  `Board.recoverStack` (preserve `stack_run`/`attempt`); artifacts/broken/foreign
  card → `blocked`; `implementing` → `blocked` staging; valid `blocked` card is
  left alone (`team.ts:1505-1652,1853-1860`). README 750–765 matches.
- **Staging.** `plan_review` pass writes `phase=implementing, status=blocked`
  once; team only `board.block("plan accepted; implementing is stage 2b")`
  (`card-stack.ts:875-883`; `team.ts:878-905`). README 774–777 matches.
- **Cost.** Every stack result has `costKnown=false`, including recovery without
  a session; `--max-cost` + active stack cards → `TeamError("cost_not_ready")`
  before claim/worktree/session (`team.ts:670-683,1529-1535,1716-1727`). README
  779–783, 1230–1233 matches.
- **`--board`.** Read-only open; stack line adds `flow=`, `stack=<phase>`,
  `stack_run=`; `spec:` path; one `approve:` for every `awaiting_spec` card
  (session included, without stack fields); `stack: missing|invalid` warning and
  exit 0 (`cli.ts:1258-1374`). README 695–711 matches.

No README claim of working stack merge/implementing/cost reconciliation was
found; the limitations section explicitly says these are 2b/2c (README
1271–1273).

## C15 / C16

### C16 — pass against current behavior

All ten C16 rules were checked against code:

- v7 schema/rebuild/index/read-only — matches (`store.ts`).
- one `card-checkpoint` writer, `Board` does not import/read card
  (`grep` on `board.ts`/`store.ts` returns no card refs) — matches.
- tmp→rename + CAS — matches (`card-checkpoint.ts:205-207,451-509`).
- start order/attach-only-NULL — matches (`team.ts:740-814`;
  `board.ts:572-614`).
- cross-run/reset-stack — matches (`team.ts`; `board.ts:669-708`).
- recovery matrix — matches (`team.ts:1505-1652`).
- phase/status invariants — matches (`card-checkpoint.ts:283-387`).
- 2a staging + live CLI rejection — matches (`card-stack.ts`; `cli.ts:648-659`;
  `team.ts:878-905`).
- hash guard before planning/plan_review, recheck after review — matches
  (`card-stack.ts:258-339,673-690,800-862`).
- costKnown=false + `cost_not_ready` — matches (`team.ts:670-683,1716-1727`).
- C16 note explicitly says reconciliation/appliedUsageKeys, per-agent budget,
  external merge, implementing/verifying/closing sessions and live smoke are
  2b/2c, not 2a guarantees (SYSTEM_INVARIANTS:462). Pass.

C16 test references resolved to real tests in `board.test.ts`,
`card-checkpoint.test.ts`, `card-stack.test.ts`, `team.test.ts`,
`cli-board.test.ts`, `board-graph.test.ts`.

### C15 — fail (stale invariant, fixed in rework)

SYSTEM_INVARIANTS line 412 (C15) still states as a current rule:

> `spec-ready` is status-only ... it does not read or write `SPEC.md`, no hash,
> no approval ... (the C3 approval hash/checkpoint is deferred to phase 2).

Line 413 adds: "the C3 approval hash/checkpoint is deferred to phase 2."

For `flow=stack|stack_strict`, phase 2a `spec-ready` does read `SPEC.md`,
rewrites `Status:` to `confirmed`, computes SHA-256, writes `approval` and
`phase=planning` (`cli.ts:1716-1766`; `card-checkpoint.ts:603-647`). README
1244–1248 and C16 already describe this correctly, so C15 now contradicts both
the code and the adjacent section. The C15 schema rule at line 416 was updated
to reference v7/C16; the `spec-ready` rule was missed.

Required docs fix (not runtime code): qualify the C15 rule to
`flow=session` (phase-1 status-only), and cross-reference C16 for stack cards;
remove/rewrite "deferred to phase 2" so it is not a stale promise.

## Other findings (minor, docs precision)

1. **README `set-flow` wording.** README 671–673: "`set-flow` меняет flow ...
   без `card.json`". Code checks only a card for the current `stackRun`
   (`cli.ts:1830-1838`); after `reset-stack` (`stack_run=NULL`) an old evidence
   `card.json` remains but does not block `set-flow`. PLAN §1.9 intends
   "current checkpoint" semantics. Suggest "без текущего `card.json` для
   `stack_run`". No behavior change requested.
2. **README phase-1 note vs stack no-op.** README 604 says `spec-ready` outside
   `awaiting_spec` is `invalid_transition`; for a stack card in `backlog`,
   `spec-ready` is an exact successful no-op (`cli.ts:1747-1758`). The sentence
   is under "Переходы phase 1", but the stack section does not mention the
   `backlog` no-op. Clarify if the crash-window/idempotency behavior should be
   documented.
3. **README hash-guard phrasing.** README 767–768 says SHA-256 of
   `SPEC.md`/`PLAN.md` is checked before `planning` and `plan_review`; before
   `planning` only `SPEC.md` exists (PLAN is produced by the planner), before
   `plan_review` both are checked. C16 wording is accurate; README could mirror
   it.

None of these minor items changes the runtime verdict; they are text edits.

## Regression / contracts / hidden state

- Full unit/CLI suite: 980/980 pass, including session-flow regression and
  read-only v6/v7 suites; no paid calls.
- `flow=session` path keeps `stack_run=NULL`/no card; session `spec-ready`
  remains status-only (`cli.ts:1812-1819`), and session `awaiting_spec` retains
  its `approve:` line (`cli.ts:1332-1349`).
- `Board` remains the only `board.db` writer; `card-checkpoint` only writes
  `card.json`; `team.ts` orchestrates both but does not write their files
  directly. `grep` confirms no card refs in `board.ts`/`store.ts` and no board
  refs in `card-checkpoint.ts` except the type-only `TaskFlow` import.
- No new hidden global state; the feature is injected via
  `CodingTeamOptions.cardStack` and is absent in the live CLI in 2a.
- `git diff --check` clean; no unrelated formatting.

## Not verified

- No live/paid stack run: live CLI `--board-flow stack|stack_strict` is rejected
  by design; no OpenCode sessions were opened.
- No external `implementing`/`merge`/`accept` evidence: out of 2a scope, not
  promised by README/C16.
- README examples were checked against code paths, not executed character by
  character; indentation in the `awaiting spec` sample (README 698–703) differs
  cosmetically from `showBoard` output.
- C12 is not marked done; no `.context/code-verification-report-board-phase2a.md`
  was produced or required by this check.

## Boundaries

- Code, README, SYSTEM_INVARIANTS, SPEC and PLAN were not edited.
- Only this report was written, under `.context/`.
- C12 not started; the C11 card is checked but cannot be closed as-is while
  the C15 stale rule remains.

---

## Re-verify (2026-12-07) — after C11 rework

**Verdict: pass** (this section supersedes the initial fail)

`Defect class: none`

### Closure of the blocking defect

- C15 line 412 now scopes status-only to `flow=session` and explicitly says
  stack/stack_strict `spec-ready` reads `SPEC.md`, confirms `Status:`, computes
  SHA-256, writes `approval` and `phase=planning`, with a C16 reference.
- Line 413 no longer says the checkpoint is unconditionally "deferred to phase
  2"; it correctly says it stayed deferred through phase 1 and now lands only on
  stack cards as the C16 checkpoint.
- `grep -n "flow=session\|C16\|deferred to phase 2" SYSTEM_INVARIANTS.md` shows
  only the corrected scoped rules (412–416) and the C16 section/note; no
  unconditional "spec-ready does not read SPEC" remains.
- C16 is unchanged and still explicitly 2a-only (line 462); 2b/2c items are
  named as future extensions, not guarantees.

### README clarifications

- **`set-flow`** (README 673–676): only `backlog` + `stack_run=NULL`; a card is
  checked only for the current `stack_run`, so the old evidence card after
  `reset-stack` does not block. This matches `cli.ts:1823-1843` and
  `Board.setFlow` (`board.ts:641-667`).
- **`backlog` no-op** (README 604–606): the stack-card exception is now
  documented — `spec-ready` from `backlog` is an idempotent no-op that closes
  the crash window. This matches `prepareStackSpecReady` returning `undefined`
  after the hash check (`cli.ts:1747-1758`).
- **Hash guard** (README 770–772): `SPEC.md` before `planning`; `SPEC.md` and
  `PLAN.md` before `plan_review`. This matches `card-stack.ts` (SPEC guard in
  planning; SPEC+PLAN guard in plan_review).
- No new incorrect behavioral claim was found. C16 remains 2a-only.

Minor non-blocking wording nit: in the same phase-1 note, the concluding
sentence "повторная команда не даёт тихого no-op, а ту же ошибку" still reads as
a general rule immediately after the stack `backlog` no-op exception. It is
scoped by the "Переходы phase 1" heading, so it is not a new behavioral error,
but scoping it explicitly to phase-1 cards would remove the apparent
contradiction.

### Commands (re-verify)

| Check | Command | Exit | Evidence |
|---|---|---|---|
| Whitespace | `git diff --check` | 0 | no output |
| Typecheck | `npm run typecheck` | 0 | `tsc --noEmit`, no errors |
| Full tests | `npm test` | 0 | `tests 980`, `suites 138`, `pass 980`, `fail 0`, `duration_ms 29208.6` |
| C15 grep | `grep -n "flow=session\|C16\|deferred to phase 2" SYSTEM_INVARIANTS.md` | 0 | 412 scoped `flow=session`; 412 stack branch → C16; 413 historical "stayed deferred through phase 1" |
| README grep | `grep -nE "set-flow\|backlog\|plan_review\|SHA-256" src/v2/README.md` | 0 | 604–606 backlog no-op; 673–676 current-card wording; 770–772 hash guard |
| C12 | `grep -nE "^## C12\|Status:.*C12" PLAN.md` | 0 | C12 header at 1426; no done status |

### Not verified (re-verify)

- No live/paid stack run; no external implementing/merge/accept evidence.
- README examples were compared with code paths, not executed verbatim.
- C12 is still not started; no 2a evidence report was produced by this check.

### Boundaries (re-verify)

- Docs, code, SPEC and PLAN were not edited; only this report was updated.
