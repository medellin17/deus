# System invariants

## Runtime P1 — R1 async gate

- **Rule:** `runCheck` and `runGate` are async; every call site must `await` them.
  **Why:** A synchronous gate blocks all sessions in the process.
  **Check:** `src/__tests__/v2/gate.test.ts` ("does not block the event loop while a check runs").
- **Rule:** Every gate call passes the run `AbortSignal`; a check aborted by the run is not a normal red gate and must not trigger retry.
  **Why:** Abort must stop work promptly without being mistaken for a failing check.
  **Check:** `src/__tests__/v2/gate.test.ts` ("aborts a running check", "marks an interrupted gate as aborted").
- **Rule:** An interrupted baseline is never persisted as a partial red baseline; resume uses skipped/unavailable baseline and therefore strict checks.
  **Why:** A partial snapshot would permanently weaken the comparison for later steps.
  **Check:** `src/__tests__/v2/pipeline.test.ts` ("does not save an aborted baseline as a red baseline").
- **Rule:** Abort is checked before commit, merge and accept; pipeline `applyRun` receives the top-level signal, not only the conflict resolver signal.
  **Why:** A cancelled run must not land changes after the user stopped it.
  **Check:** `src/__tests__/v2/apply.test.ts` ("does not commit or merge when already aborted").
- **Rule:** If abort happens after a merge created by this run, rollback is attempted only when HEAD still equals that merge commit and `reset --keep` is safe.
  **Why:** Rolling back past work that arrived after the merge would destroy unrelated commits.
  **Check:** `src/__tests__/v2/apply.test.ts` ("rolls back its own merge when aborted after merge").
- **Rule:** `done` still requires a real passed gate and post-gate; async conversion does not weaken baseline, merge or rollback semantics.
  **Why:** Async must not turn a task green without verification.
  **Check:** `src/__tests__/v2/pipeline.test.ts`, `src/__tests__/v2/team.test.ts` (done requires passed gate).

## Runtime P1 — R2 HTTP deadlines and delivery safety

- **Rule:** Every runner-owned OpenCode call goes through `withRequestDeadline`; service discovery/ensure finishes before the project lock is acquired.
  **Why:** A silent HTTP/service call must not hold the process or project lock forever.
  **Check:** `src/__tests__/v2/http.test.ts`, `src/__tests__/v2/http-socket.test.ts`, call order in `src/v2/cli.ts`.
- **Rule:** An operation has one absolute deadline starting before its first snapshot/read; cleanup uses a fresh signal and one shared budget no longer than `step timeout + cleanup budget`.
  **Why:** Per-call timeouts must not add up into an unbounded step or follow-up.
  **Check:** `src/__tests__/v2/executor.test.ts` and `src/__tests__/v2/sessions.test.ts` deadline tests.
- **Rule:** A started prompt that times out or aborts before acceptance is `deliveryUnknown`, never `delivered`.
  **Why:** Retrying an unconfirmed prompt can duplicate a turn and its spend.
  **Check:** `src/__tests__/v2/sessions.test.ts` and `src/__tests__/v2/wake.test.ts` deliveryUnknown tests.
- **Rule:** A wake claim covers worst-case delivery plus outbox finalization. A possible delivery whose outbox transition cannot be written enables `wake.disabled`; a stale claim lost to a new owner does not.
  **Why:** DB failure must fail closed, while lease takeover must let the new owner finish the same idempotent batch.
  **Check:** `src/__tests__/v2/wake.test.ts` lease, claim-lost and kill-switch tests.

## Runtime P1 — R3a cost semantics and persistence

- **Rule:** Unknown cost is never represented as known zero; only explicit free models, finite positive reported cost, or a finite token estimate for a known model establish knowledge.
  **Why:** Zero-coercion lets `maxCost` be bypassed and misreports spend.
  **Check:** `src/__tests__/v2/pricing.test.ts` and `src/__tests__/v2/executor.test.ts` cost-knowledge tests.
- **Rule:** Unknown survives retries, planner checkpoints, advisor verdicts, conflict resolution and team aggregate; a later known attempt cannot erase it.
  **Why:** Aggregate spend must fail closed whenever any component is unknown.
  **Check:** `src/__tests__/v2/pipeline.test.ts`, `planner.test.ts`, `team.test.ts` and `pricing.test.ts`.
- **Rule:** Legacy zero cost and legacy retries without `priorCostKnown=true` are unknown.
  **Why:** Old checkpoints cannot distinguish free-zero from missing price/tokens.
  **Check:** `src/__tests__/v2/pricing.test.ts` legacy matrix and `pipeline.test.ts` aggregate fixtures.
- **Rule:** Every failed gated/planner attempt is persisted before the next attempt starts.
  **Why:** A crash between attempts must not lose spend or repeat work with a fresh budget.
  **Check:** `src/__tests__/v2/pipeline.test.ts` retry checkpoint and `planner.test.ts` onCheckpoint test.

## Runtime P1 — R3b cost cap enforcement and display

- **Rule:** A cap preflights the run model and active registry overrides; unknown model price and `maxCost=0` refuse before the first session, while `--no-max-cost` explicitly disables configured caps.
  **Why:** A cap cannot be enforced against an unknown model, and zero means no work.
  **Check:** `src/__tests__/v2/pricing.test.ts`, `cli-team.test.ts` and `pipeline.test.ts` preflight tests.
- **Rule:** Before new work, known spend `>= cap` stops; after the current operation, unknown or known spend `> cap` fails it; exact equality may finish the current gate/merge but starts nothing new.
  **Why:** The boundary must be deterministic across pipeline, planner, team, advisor and resolver.
  **Check:** `pipeline.test.ts`, `planner.test.ts`, `team.test.ts` and `apply.test.ts` cap-boundary tests.
- **Rule:** A team cost-stop keeps the attempt branch, worktree and review evidence outside sweep.
  **Why:** Early budget failure must not destroy unverified work or the diff needed for a decision.
  **Check:** `src/__tests__/v2/team.test.ts` preserved-evidence test.
- **Rule:** Unknown cost is rendered as `unknown`, never `$0.0000`.
  **Why:** Output must match the fail-closed accounting semantics.
  **Check:** `cli-team.test.ts` formatter and `pipeline.test.ts` artifact tests.

## Runtime P1b — durable wake delivery and cost

- **Rule:** Before the first wake prompt, a batch row stores the stable `msg_...` id, exact text, recipient, baseline and model. Every retry reuses those values.
  **Why:** A crash between prompt admission and outbox commit must not create a second message or change the admitted payload.
  **Check:** `src/__tests__/v2/wake.test.ts` crash-window and same-id tests; live OpenCode 2.4.2 probe.
- **Rule:** A prepared batch is resumed as the same batch; new events are not coalesced into it after a crash.
  **Why:** Changing membership or text would break service idempotency and cost attribution.
  **Check:** `wake.test.ts` partial-cancel and lease-takeover tests.
- **Rule:** Only the current claim token may complete/fail/renew a batch. `WakeClaimLostError` is not a DB failure and must not enable `wake.disabled`.
  **Why:** A stale worker must not disable a queue that a new worker now owns.
  **Check:** `wake.test.ts` stale-worker test.
- **Rule:** Batch cost is `pending | known | unknown`; known requires finite non-negative cost, unknown requires a reason, and a coalesced batch is summed once.
  **Why:** `NULL` cannot simultaneously mean queued and unknowable.
  **Check:** `wake.test.ts` cost-state matrix and `cli-wake.test.ts`.
- **Rule:** Unknown wake cost continues the wave with an explicit warning; known subtotal still enforces the wave cap.
  **Why:** This is the approved soft-cap policy, and unknown must remain visible rather than masquerade as zero.
  **Check:** `wake.test.ts` unknown-continuation and known-cap tests.
- **Rule:** Schema v4 migration/backfill is atomic and idempotent; read-only v3 status does not migrate; prune removes orphan batches.
  **Why:** Existing boards must remain readable and batch rows must not accumulate without events.
  **Check:** `wake.test.ts` migration/read-only/prune tests.

## Orchestration C0 — model policy

- **Rule:** Effective step model has one priority: explicit `--model` → `stepModels[step.id]` → built-in/profile model → agent frontmatter → run-level fallback.
  **Why:** Multiple independent overrides make cost attribution and resume nondeterministic.
  **Check:** `src/__tests__/v2/model.test.ts` and `executor.test.ts`.
- **Rule:** Unknown `stepModels` step ids and invalid model references fail before the first session; capped runs preflight every effective static-step model.
  **Why:** A typo must not start paid work or be discovered after side effects.
  **Check:** `src/__tests__/v2/cli-model.test.ts`, `config.test.ts`.
- **Rule:** `stepModels` and model profiles are not applied to dynamic `auto`/`--from-plan` steps in this stage; frontmatter and run fallback remain.
  **Why:** Dynamic step ids are not known before the first session, and the SPEC defers per-step models for these modes.
  **Check:** `model.test.ts` and `cli-model.test.ts`.
- **Rule:** Every real `StepExecution` records the actual model used, and artifacts/summary render it.
  **Why:** Cost and session evidence must identify the model that actually ran, not only the run fallback.
  **Check:** `executor.test.ts` and `pipeline.test.ts` artifact assertions.

## Orchestration C1 — stack roles

- **Rule:** Stack uses exactly `architect`, `planner`, `reviewer`, `implementer`, `verifier`; live agent id is resolved before execution and optional local `role` metadata must match. `implementer-local` is an optional executor attached to the implementer phase, not a sixth stack role.
  **Why:** A phase must not silently run under the wrong role or an unavailable agent, while mechanical cards still need a distinct executor.
  **Check:** `src/__tests__/v2/roles.test.ts` and `registry.test.ts`.
- **Rule:** Every stack phase except implementer/close receives the read-only overlay; reviewer/verifier cannot edit, shell or spawn subagents.
  **Why:** Review independence and read-only investigation must be enforced by the runner, not only prompt text.
  **Check:** `roles.test.ts`; stack integration tests in C3–C5.
- **Rule:** Role instructions live in `.opencode/agents/*.md`, not in TypeScript prompt constants.
  **Why:** One definition is shared by stack and future pipeline mappings.
  **Check:** repository agent files and `src/v2/roles.ts`.

## Orchestration C2 — structured verdicts

- **Rule:** Reviewer/verifier output is accepted only as one JSON object (clean or one fenced block) with a validated verdict, findings and evidence.
  **Why:** Prose, duplicated verdict keys or partial JSON must never authorize a transition.
  **Check:** `src/__tests__/v2/verdict.test.ts`.
- **Rule:** `pass` has no findings; `changes_requested` has at least one actionable finding; `blocked` has a finding or evidence.
  **Why:** The state machine needs an unambiguous, actionable result.
  **Check:** `verdict.test.ts` consistency matrix.
- **Rule:** Invalid verdict is a failed phase, never an implicit pass.
  **Why:** Fail-closed behavior is required before implementation or merge.
  **Check:** parser tests and stack transition tests in C4–C5.

## Orchestration C3 — stack checkpoint and SPEC approval

- **Rule:** `runStack` is the only writer of stack phase state in `run.json`; SPEC and checkpoint writes are atomic.
  **Why:** A crash must not expose a half-written SPEC or a checkpoint that claims an unfinished transition.
  **Check:** `src/__tests__/v2/stack.test.ts` persisted state and temporary-file assertions.
- **Rule:** Discover ends only in `awaiting_spec`/`waiting` after a validated architect draft; planner/implementation never starts before explicit approval.
  **Why:** Non-interactive approval must be a durable user checkpoint, not an agent prompt or implicit transition.
  **Check:** stack discover/approval tests and CLI exit-code tests.
- **Rule:** Resume without `--approve-spec` never repeats completed discover; unfinished discover may retry and carries prior cost/attempt evidence.
  **Why:** Paid completed work must not be repeated, while failed work must remain resumable and accounted.
  **Check:** stack waiting-resume and failed-discover tests.
- **Rule:** Approval rewrites a draft `Status:` line to `confirmed` (or inserts it), then hashes the exact approved bytes and stores the same hash in `spec` and `approval`; later mismatch blocks before another phase. Open questions are printed, written to `questions.md` and passed to the planner as accepted assumptions.
  **Why:** The file is what planner/reviewer read; approval must not leave a contradictory `draft` header, and accepted questions must stay visible instead of being lost in the checkpoint.
  **Check:** `src/__tests__/v2/stack.test.ts` `confirmSpecStatus`, approval-status, questions and post-approval tamper tests.
- **Rule:** Stack run and approval resume hold the existing project lock; `waiting`/`blocked` return exit code 2.
  **Why:** Approval must not race another writer, and automation must distinguish human checkpoints from runner failure.
  **Check:** `cli-stack.test.ts` and lock call path in `src/v2/cli.ts`.

## Orchestration C4 — planner and plan review

- **Rule:** StackPlan is a strict 1–8 card schema with unique ids and dependencies only on earlier cards; `kind?: mechanical|exploratory` is optional (legacy plans have no field), and `PLAN.md`/`plan.json` are deterministic runner-owned artifacts. The ceiling is a guard, not a target: the planner prompt asks for cards that fit one implementer session, and a 9+ card plan is a plan defect that gets one rework (`planLimitRework`), then `blocked` on a second attempt, without consuming the reviewer's `planRework`.
  **Why:** C5 executes a linear card sequence and must not infer agents, permissions or ordering from model prose; a valid but oversized plan must not fail the run and burn planner retries, and two different plan corrections must not share one budget silently.
  **Check:** `stack-plan.test.ts` golden bytes/hash test and `stack.test.ts` card-ceiling rework/block tests.
- **Rule:** The stack planner prompt excludes runner-owned `SPEC.md`, `PLAN.md` and `plan.json` from card diffs and clean-git criteria.
  **Why:** These files exist before implementation; treating them as card changes creates impossible acceptance criteria and false rework.
  **Check:** `stack.test.ts` planner prompt assertions and a controlled planner run whose checks do not require a clean git status.
- **Rule:** Planner and reviewer attempts are checkpointed with role, attempt, prior cost and cost knowledge before output parsing; invalid plan/verdict fails the run. The unsuffixed step artifact is the latest attempt, and the attempt it replaces is kept as `*-attempt-<n>.md`.
  **Why:** Paid attempts must survive crashes, malformed model output must never authorize implementation, and a reworked plan or review must keep the evidence of why the run went back.
  **Check:** `stack.test.ts` invalid-output, resume, cost-carry and rework-artifact tests.
- **Rule:** Plan review allows exactly one persisted `planRework`; the first `changes_requested` returns formatted findings to planner, the second blocks.
  **Why:** The retry budget belongs to the checkpoint, not to prompt text or model memory.
  **Check:** stack rework and second-changes tests.
- **Rule:** A plan is accepted only after reviewer `pass` and fresh SPEC/PLAN hash checks both before and after review; `implementing` is not execution in C4.
  **Why:** Files changed during review must not be accepted under a stale verdict, and C5 owns all code changes.
  **Check:** stack pass, PLAN tamper and changed-during-review tests.
- **Rule:** Reviewer/verifier artifacts render structured verdicts; stack progress exposes plan/review attempts and phase changes.
  **Why:** Human and automated resume need actionable evidence, not only raw model JSON.
  **Check:** `pipeline.ts` artifact rendering, `plan-review.md` assertions and CLI progress tests.

## Orchestration C5 — card implementation, gate, verification and close

- **Rule:** Exactly one accepted PLAN card is implemented per `implement-<card-id>` step; cards advance only after verifier `pass`. The step executor is `implementer-local` only for `kind: mechanical` and only while the card is neither escalated nor in verifier rework.
  **Why:** Linear card boundaries keep changes reviewable, and a local model must not take exploratory work or a card that already failed verify.
  **Check:** routing and verify-rework tests in `src/__tests__/v2/stack.test.ts`.
- **Rule:** `cardEscalated` and `escalationFeedback` are separate from `cardRework`/`cardPlanRework`; escalation sets `gateAttempt=0` and disables `requireChanges` for the paid attempt.
  **Why:** A local block must not consume paid retry budgets, and a local partial diff must not fail the paid call before gate/verifier.
  **Check:** escalation, gate-retry and no-op tests.
- **Rule:** Every paid implement/close attempt stores a fresh worktree fingerprint; `requireChanges` ignores `.deus/**`, `SPEC.md`, `PLAN.md` and `plan.json`, but hashes tracked diffs and untracked contents.
  **Why:** Runner-owned documents must not satisfy a change step, and status-only comparison misses edits to already modified files.
  **Check:** idle-card fingerprint test and git fingerprint implementation in `stack.ts`.
- **Rule:** Existing `runGate`/baseline runs after implement and close, before verifier or `succeeded`; gate retries are checkpointed independently from the one verifier rework.
  **Why:** A green model claim is not acceptance, and check repair must not consume the independent review budget.
  **Check:** gate-retry, verifier-rework and close tests.
- **Rule:** Verifier is read-only and receives SPEC, PLAN, bounded diff including untracked file contents, gate evidence and the strict verdict contract; invalid output fails closed.
  **Why:** Independent acceptance needs the actual changed bytes and machine-checkable findings.
  **Check:** verifier prompt/artifact tests and invalid/blocked verdict tests.
- **Rule:** Card rework is limited to one persisted `cardRework`; findings return to the same card, and a second `changes_requested` or any `blocked` stops without close. A mechanical card that failed verify is reworked by the paid `implementer`.
  **Why:** Retry budget and card identity belong to the checkpoint, not model memory; a failed mechanical label is evidence the card was not mechanical.
  **Check:** one-rework, second-changes and mechanical-verify-rework tests.
- **Rule:** Close uses implementer without `requireChanges`; the runner writes `close-report.md`, rechecks documents/gate and sets `closedAt` before `succeeded`.
  **Why:** Documentation may already be current, but success still needs runner-owned evidence.
  **Check:** close-without-diff and failed-close resume tests.
- **Rule:** CLI calls `applyRun` only after `succeeded` and a fresh SPEC/PLAN hash check; abort/failure never creates commit/merge/accept side effects.
  **Why:** Apply is the final side effect and must not consume a stale or unaccepted contract.
  **Check:** CLI apply guard, interrupted-card test and `state.apply === undefined` assertions.
- **Rule:** Implement, verify, close and gate retries preserve role, actual model, attempt, prior cost, cost knowledge and resumable feedback; a pending retry marker is checkpointed before session creation.
  **Why:** Paid attempts must survive crashes without duplication, reuse of a stale passed gate or turning unknown spend into zero.
  **Check:** pending gate/card rework assertions, gate cost-carry, verifier resume and close resume tests.

## Orchestration C12 — defect class in verify

- **Rule:** Every new verifier verdict names `defect`; `pass` allows only `none`, `changes_requested` allows `code|plan|spec`, `blocked` allows `code|spec|environment`. Missing or unknown values fail the phase.
  **Why:** A missing class silently routes a bad card back to implementer or accepts it as `pass`.
  **Check:** `src/__tests__/v2/verdict.test.ts` matrix.
- **Rule:** `changes_requested + plan` enters `replanning`, not implementer rework; `spec`/`environment` stop the run as `blocked`. `cardPlanRework` and `cardRework` are separate 0→1 budgets per card, and a second plan defect blocks.
  **Why:** Re-running implementer against an impossible card burns budget and can end in a false `pass`.
  **Check:** `runStack defect routing` tests in `src/__tests__/v2/stack.test.ts`.
- **Rule:** Replanning changes exactly one card: same goal, count, order and ids; all other cards deep-equal after ignoring optional `kind`, and the runner writes them back from the accepted plan. Runner writes `PLAN.md`/`plan.json` only after targeted reviewer `pass`, so the old accepted hash stays valid through a crash.
  **Why:** A planner must not smuggle a whole-plan rewrite or re-tag unrelated cards, and a crash must not strand the checkpoint without a valid plan.
  **Check:** `assertSingleCardRevision`/`mergeSingleCardRevision` tests, planner-goal-change test and resume tests.
- **Rule:** The verifier verdict stores `verifiedPlanHash`; a plan change invalidates a previous successful verify step even after `cardRework` reset.
  **Why:** Without it, a post-replan run can reuse a `changes_requested` or `pass` verdict produced against the old plan.
  **Check:** plan-defect routing test asserts a second verifier call.
- **Rule:** An implementer `BLOCKED` report is one strict JSON object with evidence; prose is not a blocker, invalid blocked JSON fails the phase. The running executor decides the route: any local block escalates to the paid implementer, a paid `needs-exploration` is treated as `plan`, paid `impossible|plan` route to replanning, paid `spec` to `blocked`, and no partial diff counts as card completion.
  **Why:** The implementer is a signal source, not the judge; a local model must not diagnose the plan, and a malformed claim must not be read as progress.
  **Check:** `src/__tests__/v2/block.test.ts` and BLOCKED/escalation routing tests.
- **Rule:** Legacy checkpoints without `cardPlanRework`/`verifiedPlanHash` read as `0`/unknown; legacy verdicts without `defect` normalize only when read (`pass→none`, `changes_requested→code`, `blocked→environment`).
  **Why:** Old runs must resume, while new agent output stays fail-closed.
  **Check:** legacy C4 checkpoint test and `formatVerdict` legacy test.

## Orchestration C13 — implementer split

- **Rule:** A mechanical card without `implementer-local`, or without a resolvable local model when `--model` is absent, fails before reviewer and before any session on every entry (`planning`, `plan_review`, `implementing`, `replanning`).
  **Why:** A silent paid fallback would make the cost report lie, and a later phase must not bypass the check.
  **Check:** A4 tests for planning, plan_review and implementing resume.
- **Rule:** Routing is `agentFor(card, progress, agents)`: escalated or verify-reworked cards use the paid implementer, mechanical cards use the local executor, everything else is paid. `state.plan[current].agent` is a persisted mirror, rebuilt from the checkpoint route, not an authority.
  **Why:** Two route sources drift after crashes and agent-list changes.
  **Check:** stale plan-mirror resume test and routing test.
- **Rule:** The local model comes from the live agent list (`PlanAgent.model` → `step.model`), not from the workdir registry and not from a silent run fallback. `--model` remains an explicit global override.
  **Why:** Global agent definitions are valid and must not run on the paid fallback.
  **Check:** `roles.test.ts` local model test, `model.test.ts` step-model precedence and `pricing.test.ts` free local model.
- **Rule:** Locals never edit `SPEC.md`/`PLAN.md`/`plan.json`; their prompt has no card-marking step. Any block is a machine JSON `BLOCKED`; `needs-exploration` is accepted only from the local executor.
  **Why:** Runner-owned document hashes must survive local execution, and a weak model must not fake plan diagnosis.
  **Check:** `.opencode/agents/implementer-local.md`, BLOCKED parser tests and `assertStackDocumentsUnchanged`.

## Orchestration C14 — agent workspace and budget

- **Rule:** `workspace: <path>` sets the session cwd to `<workDir>/<path>` (in team `<workDir>` is the task's worktree), validated with `realpath` and containment before `session.create`; a missing directory, a file, or a symlink escape fails the step before any session and costs nothing.
  **Why:** A field that silently changes nothing makes the agent header lie, and a pre-session failure must not poison `--max-cost` or per-agent budgets.
  **Check:** `workspace.test.ts` and the pre-session executor test (`cost: 0`, `costKnown: true`).
- **Rule:** `workspace: read-only` on a write-enabled step fails before the session; a read-only step is an overlay with `edit * deny` and no wider `edit`/`shell` rule, so `deny *` plus a narrow `allow` is still write. `step.workspace` overrides the agent policy, and the apply resolver uses `inherit`.
  **Why:** `read-only` must not be bypassed by a narrow allow, and conflict resolution must run where the merge happens.
  **Check:** `isWriteStep` tests, the two read-only executor tests and the apply resolver assertion.
- **Rule:** Per-agent `budget.maxCost`/`maxSteps` apply in stack and team; the effective cost cap is `clampBudget(agent, run cap)`, checked before each session. In stack an exceeded budget fails the run with the agent, spend and cap in the reason; in team it blocks only that agent's tasks, because another assignee can still finish the board. The limit is soft: one session (in team, the already-selected pool) may overshoot, and the first session on an unknown-price model is a probe.
  **Why:** A per-agent claim that can raise the run ceiling would defeat `--max-cost`, and a hard post-session stop would kill work that already passed; a spent implementer must not abort tasks owned by another agent.
  **Check:** budget stop, lower-agent-cap, clamp, team budget-block and team `maxSteps` tests.
- **Rule:** `state.stack.agentUsage` is written by `executeStackStep` per attempt, before a retry can overwrite the step entry; `team.json` `agentUsage` is written after every task and resumed from the checkpoint. Only a created session counts, and usage uses `isCostKnown` of the attempt, not `isStepCostKnown` with a foreign `priorCost`. A legacy checkpoint is rebuilt in stack (approximate) or starts from zero in team with a warning.
  **Why:** Escalation rewrites the card entry, so deriving spend from `state.steps` charges the local model's cost to the paid one and can stop the wrong agent; a resumed team run must not reset an agent's budget.
  **Check:** escalation attribution tests, local-unknown/paid-known test, pre-session resume test, team resume-usage and legacy-warning tests.
- **Rule:** A legacy checkpoint without `agentUsage` is rebuilt from `state.steps` with a warning; cost and sessions are approximate because escalation has already rewritten the entry.
  **Why:** Old runs must resume, but their attribution cannot be reconstructed exactly.
  **Check:** legacy rebuild test.
- **Rule:** `reports_to` stays validated metadata: target exists, no cycles, depth ≤ 2. No runtime routing exists until sub-orchestrators run inside a deus run.
  **Why:** Two route sources would drift, and a consumer cannot be verified before the hierarchy exists.
  **Check:** `registry.test.ts` reports_to tests; README «Реестр агентов».

## Orchestration C6 — stack CLI, artifacts and safe apply

- **Rule:** `run.md` records stack phase, SPEC/PLAN hashes, accepted plan, current card, rework counters, close timestamp and the latest structured verdict; the step table includes each verdict. Legacy summaries remain readable.
  **Why:** A run is auditable without parsing raw session output or inferring phase from timestamps.
  **Check:** `pipeline.test.ts` legacy-summary and stack-verdict summary tests.
- **Rule:** CLI prints the exact quoted resume command for every terminal checkpoint, adds `--approve-spec` only for `awaiting_spec`, and preserves an explicitly selected `--model` across resume.
  **Why:** A stale approval flag is misleading, and silently switching a model-constrained run to role profiles breaks both the user's choice and the run's evidence.
  **Check:** `cli-stack.test.ts` resume-command, status-output and help tests; explicit-model resume test in `stack.test.ts`.
- **Rule:** `--pipeline stack` rejects `--plan-only`, `--from-plan`, `--direct` and `--agent` before service discovery, including a stack selection from `deus.json` with `--plan-only` or `--agent`.
  **Why:** Stack owns role selection and planning; silently ignoring incompatible entry flags would run a different contract than requested.
  **Check:** stack CLI invalid-combination tests.
- **Rule:** A succeeded stack run with a pending merge exits `2`; only success without a pending apply exits `0`.
  **Why:** Automation must not treat an unmerged branch as a completed application of the change.
  **Check:** `stackExitCode` tests and CLI merge-pending path.
- **Rule:** `applyRun` itself refuses any checkpoint whose status is not `succeeded`, and the stack CLI rechecks SPEC/PLAN hashes immediately before invoking it.
  **Why:** Apply is the final side effect; neither a direct caller nor a stale checkpoint may bypass the success and document contracts.
  **Check:** `apply.test.ts` non-succeeded guard, stack apply assertions and interrupted-card tests.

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

## Orchestration C9 — bounded read-only swarm

- **Rule:** A swarm node runs with `edit`, `shell` and `subagent` denied and `read` allowed; the runner never opens the board, creates a worktree or touches git.
  **Why:** The feature exists for investigation, and one stray write would invalidate every finding and the project state.
  **Check:** `swarm.test.ts` handoff/final runs, git fingerprint unchanged, no board dependency in `swarm.ts`.

- **Rule:** The runner compares a fingerprint of `HEAD`, status, tracked diff and untracked files before and after the run (`.deus` excluded); any change makes the result `failed`.
  **Why:** The permission overlay is enforced by the server, and the runner needs independent proof when the result is used as evidence.
  **Check:** `swarm.test.ts` writes a file from the executor seam and asserts `failed` plus the warning.

- **Rule:** The entry agent must be inside the allowlist, and every allowlisted id must exist in the live `agent.list` before the first session; an empty allowlist is rejected.
  **Why:** Handoff targets are a closed set, and an unknown agent is an operator typo, not a model decision to make.
  **Check:** `swarm.test.ts` entry/allowlist, `unknown_agent` and CLI guard tests.

- **Rule:** `maxHandoffs`, `maxIterations`, `executionTimeoutMs` and `nodeTimeoutMs` are mandatory positive integers with defaults 3/8/900000/120000; CLI flags override `deus.json.swarm`, and invalid values fail before a session.
  **Why:** A swarm without limits is an unbounded loop, and a silently ignored typo is just as bad.
  **Check:** `resolveSwarmLimits`, `config.test.ts` and `cli-swarm.test.ts`.

- **Rule:** Only an explicit `final` with a valid structured report makes the run `succeeded`; a limit, invalid action, node failure or unknown cost under `--max-cost` yields `failed` with the partial report.
  **Why:** Guessing success from a truncated run would turn missing evidence into a claim.
  **Check:** `swarm.test.ts` no-final, invalid action, node failure and unknown-cost tests.

- **Rule:** A repeated oriented handoff `from→to` stops the swarm; `continue` is not an edge, so one agent may iterate within `maxIterations`.
  **Why:** Handoff loops are the failure mode of peer chatter, while a single agent legitimately continues its own investigation.
  **Check:** `swarm.test.ts` repeated-edge and single-agent continue tests.

- **Rule:** Models are resolved per allowlisted agent through the shared resolver (explicit `--model` → profile → frontmatter → run model), and `--max-cost` preflights every effective model before the first session.
  **Why:** A per-node model must be known for cost enforcement without letting profile drift hide an unpriced model.
  **Check:** `swarm.test.ts` unknown-model preflight; `cli-swarm.test.ts` flag precedence.

- **Rule:** Swarm takes the project lock, records its session ids in `run.json`, and rewrites `swarm.json`/`swarm.md` after every node; there is no `--resume`.
  **Why:** Partial evidence must survive abort, and serializing with team/pipeline keeps the fingerprint meaningful.
  **Check:** `swarm.test.ts` artifacts and session trace; `RunKind` includes `swarm` and typechecks.

## Orchestration C10 — opt-in pipeline agents

- **Rule:** `deus.json.pipelineAgents` only re-binds an existing step id of a static pipeline; step ids, prompts, permissions, checkpoint fields and artifacts do not change.
  **Why:** The field exists to reuse `reviewer`/`verifier` without forking pipelines or rewriting history formats.
  **Check:** `pipeline-agents.test.ts` mapping keeps task/permissions/gate; `PIPELINES` and the input array stay untouched.

- **Rule:** Unknown step ids, and any mapping for `auto`, `--from-plan`, `stack` or `direct`, fail before the first session; `direct` points at `--agent`.
  **Why:** A silently ignored mapping looks applied and produces a run with the wrong agent; dynamic pipelines have no stable ids yet.
  **Check:** `pipeline-agents.test.ts` validation tests and `cli-pipeline.test.ts` preflight tests.

- **Rule:** The mapping is applied after `getPipeline` and before `applyModelProfile`/`resolveStepModel`, so the step uses the mapped agent's role profile and frontmatter model.
  **Why:** Binding the agent later would keep the old step model and make the mapping cosmetic.
  **Check:** `pipeline-agents.test.ts` asserts `review → reviewer` resolves `PROFILE_MODELS.default.reviewer`.

- **Rule:** Every mapped agent id is checked against the live `agent.list` before the project lock, worktree and first session.
  **Why:** A typo must cost nothing, and the live server list is the only authority on which agents can be addressed.
  **Check:** `assertPipelineAgentsAvailable` unit tests; live smoke with `ghost` fails with `pipelineAgents uses unknown agent` and creates no worktree or branch.

- **Rule:** Built-in `build/fix/audit` keep their agents and advisory review steps unless `pipelineAgents` says otherwise; structured verdicts stay a stack-only contract.
  **Why:** Switching review steps to strict verdicts without transition rules would break backward compatibility.
  **Check:** Absent field leaves `getPipeline` output unchanged; existing pipeline/stack/team suites stay green.

## Orchestration C11 — verification gate

- **Rule:** Orchestration is `verified` only when typecheck, the full test suite, service smoke and controlled stack/team/swarm runs have real exit codes, artifacts and session traces; an unavailable live service leaves the task blocked.
  **Why:** Unit tests cannot prove CLI wiring, permission decisions, resume, merge or read-only guarantees against the real service.
  **Check:** `tasks/2026-11-30-deus-orchestration/code-verification-report.md` C11 and `tasks/2026-11-30-deus-orchestration/c11-smoke/` contain the commands, outputs, run artifacts and 13 collected session traces.

- **Rule:** Controlled live runs use only operator-approved models and temp git repositories; HungerG is excluded, and swarm/limit evidence must include an unchanged git fingerprint.
  **Why:** Verification must not silently select a paid profile model or mutate the development repository.
  **Check:** C11 stack/team/swarm logs name Hy4 Free or DeepSeek V4.1 Flash `high`; `swarm-handoff.json` and `swarm-limit.json` both record `git.changed=false`.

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

live evidence: 2026-12-09, run-20261209T183435009Z — both cards `done`, total $0.05031453 (known, `costKnown=true`); see `.context/code-verification-report-board-phase2c.md` (Run 2) and `.context/live-smoke-phase2c.log`.

- **Note:** C16 describes the 2c form; the 2b gate/merge/accept contract is unchanged and not weakened. Live-smoke evidence is intentionally deferred to C10, which replaces the stub line above with the actual reference and total.

## Orchestration C17 — stack fan-out mode A

Mode A fans out only `plan_review` and `verify`; it is configured in `deus.json`, never by CLI flags or an LLM.

- **Rule:** `fanout.review`/`fanout.verify` are independent opt-ins. `n` is an integer `1..5` (default `1` = off); `review.partition` is `area|angle`, `verify.partition` only `angle`; `seed` is `null` or a non-negative integer and only rotates the layout, never the model/sampling; `angles` is 1–8 unique non-empty strings, `review.angles` is required for `angle` + `n>1`, and `n <= angle pool` is rejected in `loadConfig` while the `area` pool is checked after planning. Unknown keys, including `fanout.plan`/`fanout.implement`, and a changed config on resume with an active manifest are `invalid_input` before any session.
  **Why:** A fan-out phase must be opt-in, cost-predictable and resumable; a typo that silently changes N or a sampling seed that changes model output would make layout, cost and evidence irreproducible.
  **Check:** `src/__tests__/v2/config.test.ts` "reads fan-out settings and normalizes null seed", "rejects an invalid fan-out n", "rejects invalid fan-out partitions", "rejects an invalid fan-out seed", "rejects malformed fan-out angles", "requires review angles for an angle partition with n > 1", "rejects an angle pool smaller than n", "rejects unknown fan-out keys and phases"; `fanout.test.ts` `planFanout` suite; `stack.test.ts` "rejects n > plan cards before any fan-out session".

- **Rule:** Every fan-out node runs as the phase's existing role (`reviewer`/`verifier`) with `stackPermissions(role)` and read-only tools; N sessions run in one wave in one worktree and no node writes `run.json` or project files. Before the first session and after the last, the runner re-checks SHA-256 of exact `SPEC.md`/`PLAN.md` bytes (including `plan.json` rendering) and a `stackFingerprint` of HEAD/status/diff/untracked excluding runner-owned files; any mismatch, or an unavailable fingerprint, makes the phase `failed`, withholds the aggregate and skips apply. Each node prompt also requires returning a critical finding outside its focus instead of hiding it.
  **Why:** Parallel sessions are safe only while they cannot write; a hash/fingerprint guard is independent proof, and an outside-focus critical finding must not be lost between nodes.
  **Check:** `stack.test.ts` "runs exactly n read-only node sessions and never a synthetic fourth", "runs exactly n verifier sessions over all angles and finds the aggregate by the legacy id", "fails the phase when the worktree fingerprint changes during the wave", "fails closed when SPEC.md, PLAN.md or plan.json changes during the wave", "fails an aggregated blocked resume when the read-only contract broke meanwhile", "fails an aggregated blocked resume when SPEC.md changed meanwhile", "fails a non-git plan_review resume before any fan-out session (M8/R3)" and the outside-focus assertion in the fanout DoD fixture; `roles.test.ts` read-only overlay tests.

- **Rule:** `run.json` has one writer, and the fan-out wave commits each node through the single sequential queue in `runStack` (slot replacement, step artifact, `persistRunState`), so the checkpoint is valid JSON after every commit. The manifest and pending slots are written before the first session; a pending slot is a known zero, an in-flight slot is unknown, and a known wave clears the provisional sticky `state.costKnown` only when `state.steps.every(isStepCostKnown)`. A real unknown (in-flight crash or `priorCostKnown=false`) stays unknown; under `--max-cost` a resumed unknown refuses before any session, without a cap the retry keeps `priorCostKnown=false`. With `--max-cost` all N models are preflighted before the first session, and the per-agent budget and run remainder are checked before the wave; the cap is soft and may overshoot by at most N sessions.
  **Why:** A second writer or an in-flight slot marked known can lose money or bypass `--max-cost`; a wave-level check is the only place that can account for N in-flight sessions without neighbor unknowns blocking it.
  **Check:** `stack.test.ts` "persists pending slots and rewrites each one to in-flight before its session", "resumes only the failed node at attempt 2 and keeps the known wave cost", "fails closed on an in-flight crash under a cap and retries it as unknown without one", "counts only remaining nodes on a partial resume (maxSteps = n)", "rejects maxSteps < n before the wave", "stops before the wave when the reviewer maxCost budget is exhausted", "stops before the wave when reviewer cost is unknown under an agent cap", "stops before the verifier wave when its maxCost budget is exhausted or unknown", "does not count pending node slots as sessions when agentUsage is missing".

- **Rule:** Fan-in is a pure code function, never an LLM session. It applies the §5 outcome table (any `failed`/`interrupted` node fails the phase; any `blocked` wins; otherwise any `changes_requested`; otherwise `pass`), coverage gaps become `blocked(environment)`, defect precedence is `spec > environment > plan > code`, and `blocked+plan` is normalized to `code` with deterministic evidence. Findings dedupe by `(file, line ?? 0, problem)` with max severity, evidence is merged in node order, the aggregate is compact canonical JSON with SHA-256 `aggregateHash`, and it must pass `parseVerdict`. Determinism is over the given verdicts only; model reproducibility is not promised.
  **Why:** One synthesis session would add cost, nondeterminism and a second judge; a coverage gap must never become a false `pass`.
  **Check:** `fanout.test.ts` "covers every §4.4 row and precedence example through parseVerdict", "covers the precedence table from SPEC §8.2", "ranks a failed node above a coverage gap", "turns blocked(environment) in area into blocked(environment) plus a gap", "blocks on a missing area even when every node passes", "normalizes blocked+plan to code with the deterministic note", "never emits blocked+plan and keeps the normalization evidence", "adds deterministic synthetic evidence for a coverage gap", "is independent of node arrival order", "is byte-identical for three node arrival orders", "emits one compact canonical JSON as text and renders humans only in artifact", "fails the phase instead of repairing an invalid aggregate"; `stack.test.ts` "reviews three areas with three read-only sessions and a deterministic blocked aggregate", "verifies four angles on three nodes and blocks on [pass, blocked(environment)]".

- **Rule:** Routing is unchanged and C12 is not weakened: `plan_review` `pass` → implementing, one `changes_requested` → planning, a second or any `blocked` → blocked; `verify` `pass` advances, `changes_requested+code` → one card rework, `+plan` → one replan, `spec`/`environment` or any `blocked` → blocked. A blocked aggregate, including blocked-by-routing, is terminal: the manifest stays `aggregated`, no summary is written, and resume returns the same blocked result without starting a session.
  **Why:** A blocked verdict is a human checkpoint, not a failed session; re-running it on resume would burn a session and could change a terminal decision.
  **Check:** `stack.test.ts` "blocks after a second changes_requested, keeps the manifest and resumes without sessions", "stops immediately on a blocked aggregate and keeps the manifest for a session-free resume", "stops the run on a blocked(environment) node without apply and resumes without sessions", "returns a changes_requested(code) to one card rework and verifies again at generation 2", "returns a changes_requested(plan) to one replan and verifies the revised card at generation 2", "stops on a changes_requested(spec) aggregate and resumes without sessions", "blocks a repeated changes_requested(code) once cardRework is exhausted and resumes without sessions", "blocks when cardPlanRework is exhausted and resumes without sessions".

- **Rule:** `generation` is part of the node step id (`plan-review-g<gen>-node-<i>`, `verify-<card>-g<gen>-node-<i>`), so rework creates new slots while old verdicts remain evidence. Resume with an active manifest uses the stored layout and hashes; a changed config/generation is `invalid_input`; a node slot without a manifest, a missing/extra node slot, or a non-integer generation is `invalid_checkpoint`. Completed phase summaries live in `state.stack.lastFanout` (replaced by `(phase, card)`), and `run.md` renders the active manifest plus those summaries with dedupe by `(phase, card)`, the active manifest first. Mixed-mode limits are documented: enabling `n>1` over a legacy single slot with no summary is `invalid_input` only at effective `n>1` (P10), and returning to `n=1` after a completed fan-out summary is `invalid_input` (P11).
  **Why:** Reusing a generation would overwrite a successful slot, and guessing a missing manifest would resurrect a paid phase from ambiguous evidence.
  **Check:** `stack.test.ts` "routes an aggregate changes_requested to one plan rework, then a generation-2 pass", "rejects a changed fan-out seed on resume without sessions", "rejects a node slot of an orphan generation without a manifest", "rejects a missing or extra node slot as invalid_checkpoint", "rejects a negative fanoutGeneration as invalid_checkpoint", "rejects a resumed aggregate slot whose text does not match the manifest", "rejects enabling fan-out over a legacy plan-review slot without sessions", "rejects enabling fan-out over a legacy single verifier slot without sessions", "rejects n=1 re-entry after a completed fan-out plan_review", "rejects n=1 after a completed fan-out phase instead of reusing the aggregate", "rejects n=1 re-entry after a completed fan-out verify without sessions", "rejects an active manifest when review.n drops to 1, without sessions"; `fanout.test.ts` "renders one table for a blocked manifest without summaries", "deduplicates by (phase, card) with the active manifest first", "keeps both phases after a verify rework".

- **Rule:** The aggregate is stored as a synthetic slot with the phase's legacy id (`plan-review` or `verify-<card>`), `attempt = generation`, `cost=0`, `costKnown=true`, so close and accepted-card evidence see it without new lookups. Fan-out artifacts are `fanout-<phase>[-<card>].json|.md` (assignments/focus, per-node verdict/defect/cost/model/sessionID, aggregate/hash, coverage, hashes/fingerprint, `n`/`partition`/`seed`/`generation`), node step artifacts keep their existing names, and legacy `plan-review.md`/`card-NN-*-verification.md` still render. `run.md` uses `index | focus | verdict | defect | cost | model` plus an aggregate row; on a blocked run the active manifest may leave node verdict/defect/cost/model as `—` while the aggregate row and the normal Steps table keep the real verdicts. Progress lines are `[stack] plan review node i/N — …` and `[stack] verify <card> node i/N — …`; exit codes stay `2` for blocked and `1` for failed/interrupted. The P7 `writeRunSummary` change is render-only and does not alter pipeline execution.
  **Why:** Existing close/accept evidence and operators rely on the legacy ids and table shape; the aggregate must be visible without a second source of truth.
  **Check:** `stack.test.ts` "takes a verify pass into closing with aggregate evidence in the close report", "runs exactly n verifier sessions over all angles and finds the aggregate by the legacy id", "renders the plan_review summary and the latest verify summary after a card rework"; `fanout.test.ts` "prints the exact plan_review node lines", "prints the exact verify lines with the card id", `renderFanoutRunSummary` suite.

- **Rule:** `n=1` is strict compatibility: no manifest, pending slots, synthetic aggregate or extra sessions; the old `plan-review`/`verify-<card>` step id, artifacts, resume and cost still apply. Existing stack, CLI and card-stack suites must stay green without changed expectations.
  **Why:** Fan-out is opt-in, and a default run must not change behavior, evidence or spend.
  **Check:** `stack.test.ts` "keeps strict n=1 behavior when fan-out is configured off", "keeps the legacy single verifier session when verify.n=1", "does not derive phantom reviewer sessions from pending or synthetic slots"; the existing `stack.test.ts`, `cli-stack.test.ts` and `card-stack.test.ts` suites remain green.
