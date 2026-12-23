# Team и board инварианты

## Orchestration C7 — team task agent, model and policy

- **Rule:** Schema v5 adds `board_tasks.model TEXT` through an idempotent `ALTER TABLE`; existing rows stay NULL and a v4 database upgrades without losing tasks.
  **Why:** A per-task model must be queryable and typed, not buried in artifacts, and an old board must not be rebuilt or downgraded.
  **Check:** `board.test.ts` v4→v5 migration, default-NULL and round-trip tests.

- **Rule:** A task runs with `assignee ?? --agent`; the task model resolves as `--model` → task model → the agent's live model → run model, and an explicit `--model` disables both overrides.
  **Why:** Task-level routing must not silently override an operator's explicit model choice, while the default path keeps the old `--agent`/run-model behavior.
  **Check:** `resolveTaskModel`, `resolveTaskAgent` and team session tests in `team.test.ts`.

- **Rule:** Every non-terminal team task is validated before the run claims anything: an unknown assignee is `unknown_agent` and an invalid stored model is `invalid_input`, both before the first session.
  **Why:** A typo must not burn a worktree, a claim or a paid session.
  **Check:** `team.test.ts` unknown-assignee, invalid-model and no-session assertions.

- **Rule:** The board's own claim holder in `assignee` is not a role: when it is not a live agent id but equals the run actor, the task falls back to `--agent`.
  **Why:** `claim` writes the actor into `assignee`, and a reworked or retried task must not turn the actor name into an agent id.
  **Check:** `resolveTaskAgent` actor-fallback test and rework-path team runs.

- **Rule:** `CodingTeamOptions.policy` is passed to worker sessions; the auto-lead advisor keeps its own deny-all policy.
  **Why:** The project policy governs code-writing sessions, while the advisor must never gain tools regardless of project settings.
  **Check:** `team.test.ts` custom-policy session test (permission reply is `reject`).

- **Rule:** With `--max-cost`, preflight covers the run model and every effective task/agent model before any claim; an unknown price fails the run.
  **Why:** Task-level model routing must not bypass the cost guard.
  **Check:** `team.test.ts` effective-model cost-cap test.

## Orchestration C8 — team resume и безопасный retry

- **Rule:** `--team-run --resume <runId>` reuses the run id and `.deus/runs/<runId>/team.json`; the checkpoint records teamId, model, checks, requested task ids, per-task outcomes and a terminal summary, and is replaced atomically after every task.
  **Why:** Worktrees, branches and the audit trail hang off the run id, and a crash must leave evidence without making the board the only record.
  **Check:** `team.test.ts` resume record assertions and `cli-team.test.ts` run-id reuse tests.

- **Rule:** A team resume refuses a checkpoint of another team (`invalid_input`) or a pipeline `run.json` (`invalid_checkpoint`) before discovery; a valid id without a checkpoint continues from the board with a warning.
  **Why:** A wrong team or a pipeline checkpoint would at best produce confusing failures and at worst overwrite another run's state.
  **Check:** `team.test.ts` team-mismatch and `cli-team.test.ts` checkpoint tests.

- **Rule:** A resume recovers only the `running` tasks whose runner ref belongs to its own run id; stale-lock or crash-note recovery stays project-wide.
  **Why:** Resume is explicit evidence that one run died, not that every other run's task is debris.
  **Check:** `team.test.ts` own-task recovery, foreign-run left running, and record status `waiting`.

- **Rule:** `done` tasks are never claimed, accepted or merged again; a branch merged before the crash does not produce a second merge on resume or retry.
  **Why:** A repeated merge is a duplicated commit and a repeated accept is a false completion.
  **Check:** `team.test.ts` no-replay and already-merged tests (HEAD and commit count unchanged).

- **Rule:** A retried blocked task starts a new attempt and reads the previous branch's diff, falling back to the newest `deus/t-<task>-*` branch when `block` cleared the board artifacts.
  **Why:** Losing the diff makes the retry start blind, and the board deliberately forgets artifacts on block.
  **Check:** `team.test.ts` retry test asserting the prompt contains the old branch diff and the new branch has the next attempt number.

- **Rule:** A team resume restores total work and lead cost from `team.json.summary` and enforces `--max-cost` against that total; `summary.cost` is a whole-run sum, not a per-invocation sum. Unknown prior cost blocks new work with `--max-cost`.
  **Why:** A resumed run that starts its budget from zero can spend the cap twice, and a per-invocation total misreports the money already gone.
  **Check:** `team.test.ts` accumulated-cap, unknown-prior-cost and no-double-count resume tests; `team-state.ts` summary validation.
- **Rule:** A non-zero team exit code prints the exact resume command; a failed checkpoint write is a warning, not a reason to lose finished merges.
  **Why:** Recovery must be discoverable, and evidence is not a safety gate.
  **Check:** `cli-team.test.ts` resume-command formatting test.

## Orchestration C15 — board ideas phase 1

- **Rule:** ready parity: `--board-graph` and `--team-run` pick the same ready set — both apply the shared `readyTasks` predicate from `board-ready.ts` to the same team task list (`selectReadyTasks` is the runner-side implementation).
  **Why:** The graph is the runner's projection; drift means the board shows "ready" for tasks the runner won't take, or vice versa.
  **Check:** `board-graph.test.ts` "matches selectReadyTasks by ID and order on a mixed board"; `team.test.ts` `selectReadyTasks` suite (C7).

- **Rule:** `listTeamTasks` has no `limit`: the ready/planning/`awaitingSpec` paths see every team task, so graph parity holds past 1000 tasks; `waiting`, `review` and recovery keep `limit: 1_000`.
  **Why:** The old 1000-task cap truncated the ready set and broke graph parity on large boards.
  **Check:** `board-graph.test.ts` "keeps parity past the old 1000-task cap"; `board-ready.ts` `listTeamTasks`.

- **Rule:** `--board-message` writes only the `task/human-message` event: it does not change the task status and does not read or write the runner's `task/message` events; the runner sees the note only in the rework prompt (last three, clipped to 500 chars).
  **Why:** A human note is context, not state; mixing the two event types would change the rework-prompt semantics.
  **Check:** `team.test.ts` "clips human notes in the prompt but keeps the full event"; `board.test.ts` `addHumanMessage`; `cli-board.test.ts` `--board-message` suite.

- **Rule:** `awaiting_spec` is not taken by `--team-run` (ready is an allowlist of `backlog` and expired `claimed`), is not counted in `waiting`; while `awaitingSpec > 0` the run exits 2 and `team.json.status` is `waiting`, not an error; errors and the cost cap still win.
  **Why:** A pause is "a human must prepare a spec", not "work for the runner" and not infrastructure failure; `closeTeam` refuses while `awaiting_spec` is present (C5), `--resume` does not touch it (C8).
  **Check:** `team.test.ts` "does not take an awaiting_spec task even when named explicitly", "parks an awaiting_spec task without a session and reports exit 2"; `team-state.ts` `awaitingSpec` validation.

- **Rule:** for `flow=session`, `spec-ready` is status-only: from `awaiting_spec` to `backlog`, clears leftover claim/lease/`execution_ref`, does not change `attempt`; it does not read or write `SPEC.md`, no hash, no approval, no model/session/cost (budget is C14) and it is a UX gate, not a verification gate (C11). For `flow=stack|stack_strict` (phase 2a) it is no longer status-only: it reads `SPEC.md`, confirms `Status:`, computes SHA-256, writes `approval` and `phase=planning` — see C16.
  **Why:** Phase 1 owns no spec content; a UX gate must not create a second source of truth or hidden cost. The C3 approval hash/checkpoint stayed deferred through phase 1 and now lands only on stack cards as the C16 checkpoint.
  **Check:** `board.test.ts` `awaitSpec`/`markSpecReady` (session, status-only); stack `spec-ready` approval/hash in `cli.ts` + `card-checkpoint.ts` (C16); `team.test.ts` "runs ready work while an awaiting_spec task stays parked".

- **Rule:** Schema v6 adds only `awaiting_spec` to `CHECK(board_tasks.status)`; v6 itself has no `flow`/`stack_run`. v7 (phase 2a) adds those two columns through a separate single-transaction rebuild (C16). Every migration is idempotent via `user_version`, forward-only; read-only paths (`--board`, `--board-graph`) work on v6 without migrating.
  **Why:** v6 owns the spec pause only; mixing the 2a columns into the same phase would make the phase-1 contract and its read-only guarantee depend on phase-2 code.
  **Check:** `board.test.ts` v4→v6/v6→v7 migration tests + `store.ts` `migrateBoardTasksV6`; `cli-board.test.ts` `--board-graph` read-only.

- **Rule:** `--board-graph` is read-only: it creates no `.deus`, migrates nothing and writes no events; exit 0 when clean, exit 1 on diagnostics (cycle, missing dependency, corrupt `depends_on_json`) — the graph is still printed.
  **Why:** The graph is an observation and a read should be safe to run next to a live run.
  **Check:** `cli-board.test.ts` `--board-graph` suite; `board-graph.test.ts` `buildTeamGraph`/`renderGraphText`.

## Orchestration C16 — board phase 2c: implementing + external merge + cost reconciliation

Phase 2c. The 2b rules below remain in force; 2c adds the pending/complete cost ledger, exactly-once reconciliation, per-agent budget and live stack flow.

- **Rule:** Schema v7 rebuilds `board_tasks` with `flow TEXT NOT NULL DEFAULT 'session' CHECK(flow IN ('session','stack','stack_strict'))` and `stack_run TEXT NULL`; existing rows become `flow='session', stack_run=NULL`, `stack_run` is a `run-…` id and is not unique, and a partial index covers non-NULL values. `SCHEMA_VERSION=7`, one `BEGIN IMMEDIATE`, idempotent via `user_version`, forward-only; v6 read-only does not migrate; v>7 is an error.
  **Why:** `flow` selects the money/session path, so forbidden values must be unrepresentable, and phase-1 boards must stay readable before the first write.
  **Check:** `board.test.ts` "migrates a v6 board to v7…", "reopening a v7 board keeps the version and data unchanged", "does not rebuild a fresh v7 table during migration"; `cli-board.test.ts` read-only v6 suite.

- **Rule:** `card.json` under `.deus/runs/<stackRun>/<taskId>/` has exactly one writer, `card-checkpoint`; `Board` never reads it. Read-modify-write runs under the per-card cross-process lock `card.lock`: a live owner is awaited, a dead owner is taken over by pid, and a foreign or unattributable owner fails closed. The lock is not reentrant and covers only the short write — never a session, gate or git. Every write is `tmp → rename` and a CAS on the SHA-256 of the exact bytes read (`expectFileHash`) under that lock; a stale hash conflicts, a broken/foreign/version-mismatched card is `invalid_checkpoint`, and `card.flow` must equal the task flow.
  **Why:** Two writers or a last-write-wins replace would let a crash or concurrent run erase approval/usage evidence; the lock serializes RMW, and CAS still makes a lost race visible instead of silent.
  **Check:** `card-lock.test.ts` racing takeover and stale-hash suites; `card-checkpoint.test.ts` "conflicts on a second init instead of overwriting", "rejects a stale hash without changing the file", "rejects a card with a foreign taskId"; `card-stack.test.ts` "blocks a broken or foreign checkpoint without a session".

- **Rule:** Start order is flow guard → claim → worktree → `start` → `stackRun = task.stackRun ?? runId` → `attachStackRun` only when `stack_run` is NULL (stack flow, `running` only; another value is `invalid_transition`) → initial `card.json` (`phase=discover`, `status=running`) or validation of the existing one → first paid session.
  **Why:** A crash before attach leaves a safe window, while a crash after discover must never replay paid work or attach a second run.
  **Check:** `team.test.ts` "attaches after start and writes the initial card before the executor", "cross-run B continues stack run A without a second attach or card"; `board.test.ts` attach suite.

- **Rule:** Cross-run resume and `retry` use `task.stackRun`; a new run id owns only its worktree/branch/`team.json`. Stack `retry` preserves `attempt` (D1) so the same worktree resumes at `currentCard`; session `retry` still increments, and reclaim/rework increment. `retry`/`cancel` keep `stack_run`; `reset-stack` is allowed only from `backlog`/`blocked`, clears `stack_run` (blocked → backlog) and leaves the old directory as evidence.
  **Why:** The checkpoint identifies the logical work; rebinding it to every new run would lose approval/usage or create a second card, while a retry that bumped `attempt` would silently restart implementation from card 1.
  **Check:** `team.test.ts` "retry and cancel keep stack_run; reset-stack clears it", "reset-stack returns to backlog and the next run creates a new stack_run", "stack retry keeps the attempt"; `board.test.ts` retry suite.

- **Rule:** Stack recovery runs on every locked run before selection: a `running` card that is `awaiting_spec` without approval is parked with `Board.awaitSpec` and no session; any other unfinished phase, including `implementing`/`verifying`/`closing`, is blocked for a human `retry`. A missing card with an empty/absent directory goes to `backlog` via `recoverStack` preserving `stack_run`/`attempt`; a missing card with artifacts or a broken/foreign card is `blocked`; a valid `blocked` card is left alone.
  **Why:** Recovery must neither repeat a paid session blindly nor turn a repairable missing file into a permanent block, while evidence-bearing directories deserve a human decision.
  **Check:** `team.test.ts` R1(a) missing-card recovery, R1(d) awaiting-spec parking, "normalizes a running implementing card to a blocked retry", "leaves an already-blocked card alone instead of blocking it again".

- **Rule:** `phase` lists only unfinished phases (`discover`, `awaiting_spec`, `planning`, `plan_review`, `implementing`, `verifying`, `closing`); `blocked`/`failed`/`interrupted` are statuses with any non-awaiting phase. `waiting` is valid only with `phase=awaiting_spec` (or `cancelled` tombstone), and `succeeded` only with `closing`. A retry normalizes `blocked`/`failed`/`interrupted` to `running` before the next session.
  **Why:** Terminal outcomes are not phases; conflating them would let an invalid checkpoint look resumable or a waiting card look runnable.
  **Check:** `card-checkpoint.test.ts` "allows waiting only in awaiting_spec", "allows succeeded only in closing", "allows blocked/failed/interrupted with any non-awaiting phase"; `card-stack.test.ts` resume normalization.

- **Rule:** `plan_review` `pass` writes `phase=implementing, status=running` once and the same dispatch continues. Accepted PLAN cards run sequentially in the one card worktree: implementer session → runner gate → verifier; `changes_requested` allows one card rework, a plan defect one replan, and a local implementer one escalation to paid. After the last card `phase=closing`: a close session without `requireChanges`, a gate, and `close-report.md`. An implementer step that produces no changes is `failed` (except rework/escalation). An internal `blocked`/`failed`/`interrupted` never starts the external merge.
  **Why:** The 2b point is to finish the internal stack in the same run; a staging stop or a silent external merge on an unfinished card would break the phase contract.
  **Check:** `card-stack.test.ts` "resumes implementing/running and runs the accepted plan to succeeded", "runs 2 cards sequentially to succeeded", "retries the gate and records gateAttempt", "allows exactly one card rework after changes_requested", "escalates a local block to the paid implementer"; `team.test.ts` "C7: plan review pass continues implementing in the same run, board stays running".

- **Rule:** Q5: the board card `assignee`/`model` affect only the implementer. An explicit override always routes to the paid implementer; without an override the stack card kind/role decides local vs paid, and `implementer-local` keeps its own model. An unknown agent/model fails before claim and session. Phase 2c adds cost preflight for the stack roles and the effective implementer before claim and a per-agent `budget` for the mini-stack; the routing rule itself is unchanged.
  **Why:** Routing is a model/cost decision for one role, not a second source of truth for the whole card; failing before claim avoids paid work under an invalid identity.
  **Check:** `card-stack.test.ts` "Q5: board assignee/model affect only the implementer", "card model overrides the agent model and forces the paid implementer", "local implementer still uses implementerLocalModel"; `team.test.ts` "C5: an unknown stack assignee fails before claim without mutations", "C5: an unknown stack model fails before claim without mutations".

- **Rule:** Hash guard checks SHA-256 of exact `SPEC.md`/`PLAN.md` bytes against the card before `planning`/`plan_review`, before every implementer/verifier/closing session, and before external `commitWorktree`/`mergeBranch`. Approval rewrites only `Status:` and hashes the approved bytes; a mismatch blocks with "restore it or reset the stack" and starts no session or merge.
  **Why:** A contract edited after approval must not silently authorize later paid work or a merge, and a partially edited file must fail closed.
  **Check:** `card-stack.test.ts` "blocks the implementer when SPEC.md changed after approval", "blocks the verifier when PLAN.md changed during implementation", "blocks the closing session when SPEC.md changed before close", "retries after the approved SPEC bytes are restored"; `team.test.ts` "C6/C10: a SPEC edited before the external finalizer blocks the card", "C10: editing SPEC.md/PLAN.md before the external path blocks without commit or merge".

- **Rule:** Safe-boundary cancel allows a stack card in `claimed`, `running` and `review`. For `running` only the claim owner or the lead may cancel, and the runner re-reads the board before every new session and before commit/merge; seeing `cancelled`, it stops without a session or merge. The CLI tombstones `card.status=cancelled` through lock/CAS, keeps `stack_run` for audit, and forbids resume. In `review` the external path is already done, so the tombstone leaves `close-report.md` byte-identical; `claimed` without a live session only cancels the existing card.
  **Why:** A human stop must be honored between paid/git steps without corrupting evidence or letting a cancelled card resume.
  **Check:** `team.test.ts` "C9: a board cancel before the next session opens no session", "C9: a board cancel before the external finalizer stops before submit", "C9: cancelling during an implementer session keeps usage and skips verify"; `cli-board.test.ts` cancel `running`/`claimed`/`review` suites.

- **Rule:** After `card.status=succeeded` (`phase=closing`) the external team path reads `branch`/`base` from the durable card, re-checks the contract hash, then runs the same external pipeline as `flow=session`: `commitWorktree` → `mergeBranch` → post-merge gate → `submit` → `accept`. The stack itself never commits, merges or accepts. `done` requires `verification.status=passed` and a successful post-merge gate. A missing worktree or branch/base mismatch is `blocked` without merge; a no-changes external path is `blocked` for a human retry or reset, not `review`. Gate, merge and accept rules are not weakened.
  **Why:** The internal stack owns only the card; git and board acceptance keep the single external contract that already protects session cards.
  **Check:** `team.test.ts` "C10: a full stack run is committed, merged and accepted", "C10: a stack card with no changes is blocked for a human, not accepted", "C10: a merge conflict leaves the card succeeded and keeps branch/worktree", "C10: editing SPEC.md/PLAN.md before the external path blocks without commit or merge".

- **Rule:** Worktree and branch are evidence until the external merge completes. A live worktree with the same `attempt` resumes at `currentCard`; a lost worktree or another attempt restarts implementing from card 1 while approval/PLAN/ledger survive. `keepWorktrees`, merge failure and rollback follow the session path; a cancelled card keeps its worktree.
  **Why:** Restarting blindly after a lost tree would repeat paid work, while deleting the tree before merge would destroy the only merge input.
  **Check:** `team.test.ts` "C8: same-run resume with a live worktree continues from currentCard", "C8: a lost worktree restarts implementing from card 1 and keeps approval/PLAN/usage", "C8: another attempt starts implementing from card 1 instead of reusing the tree", "C8: lifecycle keeps the worktree on blocked and interrupted runs", "C8: a cancelled card does not resume and keeps its worktree".

- **Rule:** Two stack cards in one run are isolated: one failing card stays `blocked` and does not fail its neighbour; a successful card reaches `done`; the team exits 2 and `team.json` records both.
  **Why:** A stack card is a unit of work; a shared run must report mixed outcomes instead of collapsing them.
  **Check:** `team.test.ts` "C10: one failing stack card is isolated from a succeeding one".

- **Rule:** Cost truth for a stack card is `card.json.usage`, a `pending`/`complete` ledger written only by `card-checkpoint`. Every paid session first reserves a unique `usageKey` (`<stackRun>/<taskId>/<n>`) as `pending` — no `sessionId`, no cost, `costKnown=false` — under the card lock before `executor.run`, then completes the same key to `complete` with `sessionId`, cost and `costKnown` after. `pending → complete` is the only transition; a repeat complete for the same session is an idempotent no-op, any other complete is `invalid_checkpoint`, and an empty `sessionID` leaves the entry pending.
  **Why:** A durable pending reservation makes a crash or cancel visible as unknown instead of a silent `$0`, and completing the same key keeps the ledger exactly-once per session.
  **Check:** `card-checkpoint.test.ts` pending/complete validation suites; `card-stack.test.ts` "writes unknown cost as unknown, never zero"; `team.test.ts` "keeps a genuine unknown unknown after later known sessions", "treats a pending entry as unknown card knownness".

- **Rule:** Reconciliation is exactly-once: `team.json.summary.appliedUsageKeys` is the set of complete card `usageKey`s already imported into `summary.cost`/`agentUsage`. The field is optional (absence means `[]`); a present value must be a duplicate-free string array, and a malformed value, a duplicate, or an applied key with no matching complete card entry is `invalid_checkpoint`. Each complete key is added once — on a new run via the premise ledger, on resume via the persisted summary, never both — and unknown entries stay unknown (`unknown ≠ $0`). A run's knownness requires every seen entry complete and known and no pending reservation.
  **Why:** The card, not `team.json`, owns the spend; an idempotent applied-set lets a resumed run see prior money without double-counting it into the cap.
  **Check:** `team.test.ts` "imports a prior ledger once and skips an applied key", "does not double-count a stack result already reconciled", "resume does not double an applied prior", "rejects appliedUsageKeys that have no matching complete card entry", "refuses a malformed appliedUsageKeys", "reads a legacy team.json without appliedUsageKeys".

- **Rule:** `--max-cost` is an aggregate stop threshold, enforced before each paid session over reconciled work+lead spend and each agent's `budget` (clamped to the cap). The cap sees the prior card ledger; unknown spend stops the run, and a session already selected may overshoot by at most one session, so a hard ceiling is not guaranteed. The live smoke budget `$0.5` is such a stop threshold, not a hard cap.
  **Why:** A cap can only stop new work; it cannot un-spend a session already in flight, and an unknown price cannot be enforced safely.
  **Check:** `team.test.ts` "raises the prior card ledger before a session and enforces --max-cost", "allows exact cap equality for the current task but skips the next", "refuses new work when the resumed cost is unknown", "blocks the next task when its agent budget is spent", "counts the prior card ledger in the agent budget".

- **Rule:** Before a stack card is claimed, cost preflight resolves every stack role (architect, planner, reviewer, implementer, verifier, local implementer when selectable) and the effective implementer model; unknown agent/model fails before claim, and with `--max-cost` every such model must have a known price. The per-session gate then re-checks the aggregate cap and the per-agent budget before the pending reservation and session.
  **Why:** Claiming and then discovering an unknown identity or price would leave a half-started card and burn setup work; failing before claim avoids paid work under an invalid or uncapped identity.
  **Check:** `team.test.ts` "fails before claim when a stack role model has unknown price and --max-cost is set", "fails before claim when a role model has unknown price", "blocks a role before its session when maxCost is unknown", "checks the effective task model against the cost cap before work".

- **Rule:** Live CLI accepts `flow=stack|stack_strict` for `--board-task add`/`set-flow`; `flow=session` behavior is unchanged. Rollback is the CLI flow gate plus stopping the runtime: the ledger and reconciliation code stays, so disabling live flow never loses existing card evidence.
  **Why:** The live gate is the only switch that decides whether real money flows through the stack; keeping it separate from the durable ledger makes a rollback a stop, not a data migration.
  **Check:** `team.test.ts` "keeps the flow guard but does not refuse --max-cost for a stack card"; `cli-board.test.ts` `--board-flow` acceptance suite.


## Orchestration C18 — final gate after merge (финальный гейт)

- **Rule:** The final gate (финальный гейт) runs on every terminal exit whose HEAD differs from the run baseline in `run.json` (`baselineHead` + `baselineGate`, the state before the run); its failures are masked against that baseline. It is `skipped` — checks do not run and `pass` is never claimed — when HEAD is unchanged, the run was interrupted, no baseline exists, HEAD cannot be read, or HEAD moved during the gate; a skipped gate exits 2 except `head unchanged`.
  **Why:** Merges from several cards can break the combined tree even when each post-merge gate passed, but an unmoved or unreadable tree must not be reported as verified.
  **Check:** `team.test.ts` "runs the final gate on a changed HEAD", "skips the final gate when HEAD did not move", "masks a final gate failure the baseline already had", "skips the final gate on a resume without a run baseline", "skips the final gate on a resumed run with unchanged HEAD", "skips the final gate when the run is interrupted", "skips the final gate when HEAD cannot be read", "treats a HEAD moved during the final gate as unverified", "detects a HEAD moved during the final gate"; `cli-team.test.ts` "returns exit 2 for an unverified final gate and 1 for errors".

- **Rule:** A failed final gate exits 1 and writes `final-gate.json` (failed checks, merged cards, `baselineHead..HEAD` range with `rangeWarning` when unreadable); the run is marked in `team.json.finalGate`, merged `done` cards get a `task/human-message` note with the report path, and HEAD is not moved — merged work is never rolled back.
  **Why:** The failure must be durable evidence on the run and on the cards it affects, while the merged tree stays inspectable for a human instead of being silently reverted.
  **Check:** `team.test.ts` "fails the final gate without moving HEAD", "fails the final gate when the gate crashes", "writes the final gate report", "writes the final gate report when the gate crashes", "writes a final gate range warning when the range cannot be read", "omits the final gate report link when the report cannot be written", "marks the run and notes merged cards when the final gate fails", "keeps the final gate report path identical in the verdict, stdout and the note", "omits the note report link when the final gate report is missing", "leaves no final gate note on a passing run"; `cli-team.test.ts` "formats the final gate line with and without a report", "prints no final gate line for a skipped gate".

- **Rule:** There is no already-reported state: a resume with a changed HEAD rechecks against the original `run.json` baseline, and a resume warning republishes a previous `team.json.finalGate` failure. The post-merge gate is unchanged, and `done` cards are never retried or re-merged for the final gate.
  **Why:** A marker from an old HEAD must not suppress a check of the tree that actually resulted, and re-running finished cards would duplicate merges.
  **Check:** `team.test.ts` "reruns the final gate on resume against the original baseline", "checks again with the final gate on a second resume with a changed HEAD", "keeps the failed marker across a resume without a final gate", "keeps the final gate marker skipped without a previous failure", "warns about the failed final gate on resume".

## Orchestration C21 — crash-guard partial-набора (fan-out C1)

- **Rule:** Before the first claim, `--team-run` groups the team's live `flow=session` marker tasks (`[fanout-c1 …]`) by plan hash16 and requires exactly one complete matching mapping per live group. A live marker group without a full/single mapping (missing, incomplete, corrupt or ambiguous) is refused as `partial_set` before any claim; the message names the hash, the reason (`no_mapping`/`incomplete_mapping`/`invalid_mapping`) and the marker task ids, and its first action is to rerun the adapter (`--board-from-plan`), or enable `fanout.implement.mode="C1"` if the adapter refuses on that, or cancel the marker tasks. `--resume` does not bypass the guard: it runs before task selection on every launch. Ready/graph computation (C15) is unchanged — the guard refuses execution, it does not alter the ready set. A group with a `done` marker among live tasks stays locked (cancel from `done` is impossible; remedy is a new team); closed groups (only `done`/`cancelled`, no live task) never lock the run, and `cancelled` predecessors of a recovered same-hash set are excluded from the comparison.
  **Why:** The project lock only covers the live window: after a crash mid-creation the lock is gone but a half-created set remains, and executing it would run an incomplete plan as if it were the accepted one. The guard is fail-closed evidence (tasks + mappings), while the lock guard alone cannot see a dead adapter's leftovers — the lock does not replace the guard, and recovery is a repeated adapter run, not a team-run flag.
  **Check:** `plan-board-guard.test.ts` "refuses a live marker group without a mapping", "refuses an incomplete or foreign mapping", "refuses a corrupt or ambiguous mapping for a live group", "ignores closed marker groups", "accepts a recovered set with cancelled predecessors of the same hash16", "names the new-team remedy when a live group contains a done marker", "refuses a partial set left by a simulated crash before any claim", "stale lock takeover does not mask the guard", "recovery by the adapter clears the guard", "resume with a partial set is refused".

## Orchestration C23 — prune: fail-closed очистка worktree и веток по токену dry-run

- **Rule:** `--prune` dry-run is read-only: it takes no project lock, creates no `.deus`, opens the board readonly and mutates nothing; exit 0 even when every entry is `skipped`. Delete runs under the project prune lock and is impossible without the token of a preceding dry-run at the same threshold (TTL 3600 s); the snapshot is recomputed at delete time, so any drift — a new candidate, a task gone live, reuse of the same token — is a mismatch with exit 1 and zero deletions.
  **Why:** A listing that could mutate or that a live run races with would make the two-step confirmation meaningless, and a token bound to the old snapshot would authorize deleting objects nobody reviewed.
  **Check:** `cli-prune.test.ts` "dry-run on a repo without .deus leaves the tree identical and creates no .deus", "dry-run with a board leaves board.db bytes and mtime unchanged", "delete without a token exits 1 and deletes nothing", "a valid token deletes exactly the listed objects; repeat and fresh-empty cycles follow §1.2", "a snapshot that changed after the dry-run mismatches the token", "became live between dry-run and delete: token mismatch exit 1, everything intact", "lock-busy delete: a held prune lock exits 1 with the fixture intact, releases cleanly"; `prune.ts` `openBoard(..., { readonly: true })` in `buildPruneSnapshot`.

- **Rule:** Liveness sources fail closed: while `sourcesOk=false` the selector yields no candidates and every entry is `skipped(source-error)`; a delete aborts on the source gate before the token check (even an empty listing), and a source dying mid-loop aborts the remaining loop of both kinds with `sourceError=true` instead of skipping one item. Object-level state failures (dirty, detached, locked, unmerged, not-found) skip only that item.
  **Why:** An unreadable board or card means liveness is unknown; any candidate chosen then could be the tree or branch of a live task, and continuing past a dead source would delete the rest blind.
  **Check:** `prune.test.ts` "sourcesOk=false yields no candidates and every entry skipped(source-error)", "a broken source at recheck aborts: sourceError=true and nothing is deleted" (worktree loop), "board dying after the first branch deletion aborts the rest of the loop (source-error)", "a worktree-phase source error leaves the branch phase to abort itself (cross-kind)"; `cli-prune.test.ts` "broken board on dry-run fails closed: exit 0, zero candidates, source-error skips", "a broken board aborts delete before the token check, with zero deletions", "empty snapshot plus dead board: delete hits the source gate before the token, exit 1", "worktree-phase source death aborts the branch phase itself: exit 1, zero deletions".

- **Rule:** Deletion touches only the listed objects and never forces: a worktree goes through one `git worktree remove` with no flags, only when clean, attached, not locked, inside `.deus/worktrees` and still a candidate under a fresh per-item recheck; a branch goes through one argv-array `git branch -d` (never `-D`, never a remote ref), only when listed, local `deus/*`, not checked out anywhere and its tip still an ancestor of `refs/heads/master` at deletion time.
  **Why:** Force forms (`worktree remove --force`, `branch -D`) bypass git's own clean/merged guards, and an unlisted or meanwhile-unmerged object was never part of the reviewed dry-run listing.
  **Check:** `prune.test.ts` "a clean old dead attached worktree is deleted and its branch remains", "a dirty worktree is skipped and left in place", "a detached worktree is skipped and left in place", "a locked worktree is skipped and left in place", "a worktree that became live after listing is skipped(live) by the recheck", "a branch merged into master is deleted; an unlisted merged branch stays", "an unmerged branch is skipped(unmerged) and stays", "a branch checked out in a live worktree is skipped(checked-out) without an attempt", "the remote ref and remote-tracking ref of the deleted branch are untouched"; `rg -n -- "-D" src/v2/prune.ts` → no matches.

- **Rule:** Candidate ⇔ valid basis ∧ age strictly greater than the threshold (exactly at the threshold is absent, never a candidate); worktree basis is the newest regular-file mtime in the tree (walk never follows symlinks, `.git` entries skipped at any depth, a walk error invalidates the basis), branch basis is the committer date of the tip; a missing/NaN/future basis is `skipped(invalid-basis)`; an old-but-live entry is protected, never a candidate.
  **Why:** A lenient basis (root mtime, author date, partial walk maximum) makes a recently touched tree look old, and a boundary-inclusive threshold would delete objects the operator's `--older-than` did not cover.
  **Check:** `prune.test.ts` "old dead worktree is a candidate", "old live worktree is protected, not a candidate", "age exactly at the threshold is not a candidate", "future basis is skipped with invalid-basis", "NaN and missing bases are skipped with invalid-basis", "author-old/committer-fresh merged branch is young; author-fresh/committer-old is a candidate", "dangling and loop symlinks do not break the basis (walk never follows links)", "an unreadable subdirectory invalidates the basis (skipped invalid-basis, never a candidate)"; `cli-prune.test.ts` "CLI threshold edge: 60s short of 30d is unlisted, 60s past is a candidate", "false-old worktree at CLI level: a fresh file in a subdirectory unlists an aged worktree".

## Orchestration C24 — conductor board

- **Rule:** One conduct run owns exactly one board team named `conduct-<runId>`; the run card (`runCardId`) and one card per child (`boardTaskId`) live in it, and the final note of the run goes on the run card.
  **Why:** A human reads the run in one place, and a second team or a card outside it would split the evidence.
  **Check:** `ensureConductTeam` (`conduct.ts:2135-2148`), `finalizeConductBoard` (`conduct.ts:1264-1372`); `cli-conduct.test.ts` "merged run with a passed final gate exits 0, accepts the run card and closes the team".

- **Rule:** The run card is `done` and the team closed only at exit 0; exit 2 with a pending merge blocks the card and keeps the team active; a waiting exit only notes the question; exit 1 cancels the run card and closes the team only when no child session may be live and no question waits.
  **Why:** A card closed while the branch is unmerged or a session still writes would hide exactly the state the human must act on.
  **Check:** `finalizeConductBoard`; `cli-conduct.test.ts` "a pending merge exits 2, blocks the run card and keeps the team active", "a waiting checkpoint notes the question and keeps the team active", "a failed run cancels the run card and the parked child card, then closes the team", "an in-place run skips apply and the final gate, and still closes the run card".

- **Rule:** The runner is the only writer of the conductor state and of its cards; a child is accepted only after a passed gate run by the runner, and the model has no `accept` tool.
  **Why:** Acceptance must stay with the code, and a model that could accept its own child would bypass the gate.
  **Check:** `resultChild` (`conduct.ts:3011-3238`), `CONDUCT_TOOL_NAMES` (`conduct-tools.ts:37-46`); `conduct-tools.test.ts` "exposes exactly the eight spec tools and no accept/steer"; `cli-conduct.test.ts` "a failed final gate exits 1, writes the report and does not accept the run card".

- **Rule:** Every card carries an execution ref that is unique in `board_tasks.execution_ref`: the run card `conduct/<runId>`, a child `<runId>/<childId>`.
  **Why:** The column is UNIQUE; a shared constant leaves a later run card claimed by an earlier run and its team unclosable (e2e bug B4).
  **Check:** `conduct.ts:2244` (child `start`), `conduct.ts:1308` (run card); `cli-conduct.test.ts` "the run card execution ref is unique per run, not a shared constant".

- **Rule:** Exit 0 requires every child `done` or `cancelled`; a `failed` child is revived at most once through `send` or closed by `cancel`, and a run with an exhausted, uncancelled child fails instead of reporting `done`.
  **Why:** `failed`/`lost` are terminal for a turn but not a success, and a false "children are terminal" would accept a route with a broken child (e2e bug B2).
  **Check:** `decideClosing`/`exhaustedChildren` (`conduct.ts:741-769`), `finalizeConductRun` (`conduct.ts:1079-1109`); `conduct.test.ts` "never finishes with non-terminal or failed children", "closes after a failed child was cancelled", "fails the close instead of done when a failed child has no attempts left"; `cli-conduct.test.ts` "refuses exit 0 while a child is still open (no accept, no team close)".

- **Rule:** Before a child card is accepted and before the run closes as done, the runner compares `SPEC.md`/`PLAN.md` with the accepted hashes (`contractHashes` is the last accepted contract, not the file on disk): an edit accepted at a completed conductor-turn boundary moves the hash with a `contract-edited` event (approval `direct` for a direct edit, `human` for a `spec-approval` accept, never `plan_update`), while a child, external or between-turn edit still stops the run in a runner waiting for the human. The accepted-contract snapshot equals the last accepted version (including after `--answer` on a `contract-changed` waiting and a resume backfill), and `.context` is excluded from the worktree (tracked `.context` fails closed) and is not part of the contract.
  **Why:** The accepted contract is the one the card result is judged against; a card accepted against an unaccepted edit is an unapproved result, and a stale snapshot would roll back a version that was never accepted.
  **Check:** `assertContractsUnchanged` (`conduct.ts:929`) before `accept` and before `done` (`conduct.ts:4768`, `conduct.ts:1781-1783`); `conduct-tools.test.ts` "throws ContractChangedError for an external edit of either contract file", "stops the run in a runner waiting on an external contract edit"; `conduct.test.ts` "accepts a direct PLAN.md edit at strict, balanced and auto", "accepts a direct SPEC.md edit at balanced and auto", "stops a strict SPEC.md edit in spec-approval without moving the hash", "blocks on an idle change child, then re-bases and continues on --answer", "keeps the last accepted version across a re-base and a later edit"; `worktree.test.ts` "refuses tracked .context in a worktree but only warns in place".

## Orchestration C26 — peer-контекст команды (team.peerContext)

- **Rule:** C26: `team.peerContext: off | summary | full` (default `off`) enables a passive peer context for the coding team. With `summary`/`full`, before `session.create` a deterministic snapshot of the neighbors of the same run is inserted into the worker prompt: the neighbors are the live branches of the same `shortRun(runId)` and the `tasks[]` records of the current run from `team.json` (same `teamId`, own task excluded: card/status, branch, recent commits, diffstat from the run baseline, recent `task/message` notes); a merged task stays visible after the default merge removed its branch — its git reads use the recorded `commit`, records without branch or commit are skipped — plus the three cooperation rules (share early / verify independently / avoid blind agreement), capped at 6000 characters and without patch text; the cap applies to the data: the header, the rules and the truncation marker are never clipped, only an entry is truncated with `…`; the runner posts the attempt's final worker result as a `task/message` note (≤2000 characters, once per attempt). With `off` the prompt stays byte-identical and no note is posted.
  **Why:** A shared gotcha must not be paid for again by every card, but the passive snapshot must not change permissions, checks, gate, worktree or the artifact schema; a merged neighbor must not vanish when the default merge deletes its branch, and the cooperation rules must survive any clipping.
  **Check:** `config.test.ts` validation/fail-closed, `peer-context.test.ts` run boundaries/limit/determinism plus the rework cases (one oversized entry clipped with header and rules intact, 35 neighbors with the marker, a record-only merged neighbor from `team.json`, surrogate-safe clipping), `team.test.ts` byte-identical `off`, prompt section, note, resume and checks/gate/worktree isolation plus the default `keepWorktrees=false` cases (merged neighbor visible to the next task and on resume), `cli-team.test.ts` invalid config exits 1 before sessions.

- **Rule:** An invalid `team.peerContext`, an unknown key inside `team` or a non-object `team` in `deus.json` crashes `loadConfig` before the board opens and the first session (exit 1); the summary and the note never enter `checks`/`gate` and are never written to the worktree, `team.json` or `run.json`.
  **Why:** Fail-closed config and a trust boundary; a neighbor's diff is not judged by the gate.
  **Check:** The same tests plus `verifier`.

---

К индексу инвариантов: [../SYSTEM_INVARIANTS.md](../SYSTEM_INVARIANTS.md).
