# Stack-orchestration инварианты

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
- **Rule:** Every real `StepExecution` records the actual model used, including failed/interrupted attempts, and artifacts/summary render it.
  **Why:** Cost and session evidence must identify the model that actually ran, not only the run fallback.
  **Check:** `executor.test.ts` ("interrupts and removes the session when the step throws" asserts `result.model`) and `pipeline.test.ts` artifact assertions.
- **Rule:** An explicit `--model` on a pipeline run is persisted as `modelExplicit: true` in `run.json`; a resume without the flag takes the run model from the checkpoint (`state.model`) and keeps `modelExplicit: true`, so the stored pin still resolves as the explicit step model over agent frontmatter; a new explicit `--model` on resume replaces the pin and keeps the flag, and a legacy checkpoint without the field adopts it when the flag is passed. `missionResumeCommand` includes `--model <pin>` for such a run.
  **Why:** A printed mission `waiting` resume command must not silently drop the operator's model pin to the agent frontmatter or run fallback.
  **Check:** `pipeline.test.ts` ("persists an explicit model pin and renders it in the mission resume command"), `model.test.ts` (explicit model wins over agent frontmatter) and `cli-mission.test.ts` ("builds a waiting resume command with approval and quoted mission path").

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

## Orchestration C22 — stack write scope and check preflight

- **Rule:** Fresh-only validation: `assertMechanicalScope` runs on the planner response in both stack paths (`runStack` and `runCardStack`), on the revised card after replanning merge, and on plan fan-out candidates; a `mechanical` card without `files` gets one `planScopeRework` 0→1 and a second such plan stops the run as `blocked`. The three rework flags are independent budgets per source (D7): `planRework` (reviewer), `planLimitRework` (card ceiling), `planScopeRework` (scope). Exemptions: reading `plan.json`/`card.json` (`validateStackPlan` is unchanged) and `--board-from-plan` (D1/№21) — an external plan is a legacy input, C1 does not apply to it and its `files` are used only for board layout.
  **Why:** The `files` requirement must not break resume of legacy runs or the board adapter, and different plan corrections must not share one silent budget.
  **Check:** `assertMechanicalScope` tests in `src/__tests__/v2/stack-plan.test.ts` (`throws on a mechanical card without files and names its id`, `passes exploratory without files, mechanical with files, and legacy cards without kind`); scope-rework and flag-sequence tests (`reviewer -> scope`, `limit -> scope`, `scope -> limit`) in `stack.test.ts` and `card-stack.test.ts`; `cli-board-from-plan.test.ts`.
- **Rule:** Scope is a gate failure with the common limit `gate_fail=2` (`gateAttempt`, `maxAttempts` default 2): a changed path outside declared `card.files` fails the gate before `runGate` with the outside files in feedback, the retry goes to the implementer, and a second violation stops the run without verifier and without spending `cardRework`. The check applies whenever `files` is declared, regardless of `kind`; no `files` means no check. Runner-owned `SPEC.md`, `PLAN.md`, `plan.json`, `.deus/**` are excluded (`STACK_FINGERPRINT_EXCLUDES`). Lifecycle baseline: `preCardBaseline` (paths + content hashes) is snapshotted once per card at card entry and from then on only copied — never re-snapshotted on retry, pending-resume, paid escalation, verifier rework or replanning exit; `undefined` (not captured / legacy) ≠ `[]` (captured on a clean worktree); a pre-dirty file outside scope whose hash changed or that was deleted is a violation.
  **Why:** A separate scope budget or a re-snapshotted baseline would let a retry launder the violation, and comparing against `HEAD` alone would blame the card for pre-existing dirt.
  **Check:** `scope keeps rogue file visible on retry`, `pending resume keeps baseline`, `verifier rework keeps baseline`, `replanning does not launder rogue` (`stack.test.ts`); `card scope keeps rogue file visible on retry`, `card pending resume keeps baseline`, `card replanning does not launder rogue`, `legacy card without baseline skips scope check` (`card-stack.test.ts`); runner-owned exclusion tests in `stack.test.ts`.
- **Rule:** Preflight runs from `options.checks` before paid stack implement sessions: the first executable of every gate command is resolved in the worktree inside the executable attempt, before pending-mutation / loop-persist, so a refusal creates no session, spends no `gateAttempt` and writes no pending marker. It repeats on every paid attempt including gate-retry and escalated mechanical cards; a local mechanical session and the close session run without preflight. Source is only `options.checks` — `card.checks` text is never resolved and static `build`/`fix` pipelines get no preflight. Confirmed executables are a derived, lazily built set (this run's passed baseline + passed gate results + in-memory accumulation), never a persisted cache. Parser blind-spot boundary (D11, accepted): commands inside `$(…)`/backticks, `xargs` and `find -exec` are not resolved.
  **Why:** A missing executable must be discovered before the paid session, not after it; a persisted confirmation cache would be a second source of truth.
  **Check:** `preflight blocks paid session before pending marker`, `preflight repeats on gate retry`, `preflight uses options.checks only, not card.checks text (R2)`, `skips preflight for a command already confirmed by a green gate in this run`, `gives an escalated mechanical card preflight on the paid attempt (R7)`, `runs a local mechanical session without preflight (R7)`, `runs the close session without preflight (R8)` (`stack.test.ts`); `card preflight …` mirror tests (`card-stack.test.ts`); parser tests in `preflight.test.ts`.
- **Rule:** D4 subtree: a single `files[i]` entry covers that exact path and its whole subtree (`dir/**`); this is explicitly broader than the literal ⊆ of SPEC §4 C2, because a planner that declares a directory would otherwise get a false stop.
  **Why:** Exact-path-only comparison punishes declaring a directory, which is how planners naturally scope whole folders.
  **Check:** `scopeViolations and normalizeRepoPath normalize separators, subtrees and statuses` in `stack.test.ts`; subtree coverage of `card-artifacts/` in `card-stack.test.ts` and `team.test.ts` plan fixtures.
- **Rule:** Accepted interpretations: (№24) the terminal status on gate exhaustion is inherited per path — `failed` in stack vs `blocked` in card-stack; SPEC norms only "stop". (№16) plan fan-out with all candidates invalid ends as `failed` without rework, including a mechanical-without-`files` candidate counting as invalid. (№14) after a resume / new card-stack call, previously confirmed commands are re-checked locally (`command -v`, no session) — the confirmed set is rebuilt lazily, not restored from a cache. (№20/D2) changed-path source edges: `STACK_FINGERPRINT_EXCLUDES` values are used verbatim as git excludes; no HEAD (unborn) yields `undefined` and the scope check is skipped; ignored untracked files are invisible (`--exclude-standard`); a submodule is one path; a rename appears as both paths (`--no-renames`: deletion of the old path plus addition of the new one).
  **Why:** These are the recorded readings of SPEC corners; unnamed, they would be re-litigated as defects or silently "fixed" into divergence between the two stack paths.
  **Check:** `unborn HEAD skips scope check` and `scopeViolations and normalizeRepoPath normalize separators, subtrees and statuses` (`stack.test.ts`); fan-out all-invalid / resume-reparse tests (`excludes a mechanical-without-files candidate and never picks it as winner`, `excludes a stale valid:true slot whose plan omits mechanical files on resume`); D3 lazy-set behaviour in the confirmed-command preflight tests above.

## Orchestration C27 — review round: freeze/packet/verify/record

- **Rule:** One round owns exactly one revision, one packet and one receipt.
  `freeze` pins `<task-dir>/review-rN/revision.json` (git: HEAD, scope and
  canonical `diff.txt` incl. untracked with `diffSha256`; non-git `--paths`:
  `manifest.json` with `manifestSha256`); a re-freeze with a different revision
  (beyond `frozenAt`) refuses and an identical one is idempotent. `packet` pins
  `packet.json` exactly once (`packet_already_pinned` on regeneration) with
  `packetSha256`, `revisionSha256`, `lanes[]` and `inputs[]`; `record` writes one
  `receipt.json` per round. Round ≥5 refuses `freeze` without a non-empty
  `--owner-continue` and stores the decision verbatim; `packet` requires the same
  decision verbatim in `packet.md`. `inputs/` are fresh regular files at mode
  `0400`, no symlinks, no reuse of existing files.
  **Why:** Approval must bind to exact bytes: a re-pinned revision or a
  regenerated packet must not carry a verdict produced against different bytes,
  and a long round must carry an explicit owner decision instead of an implicit
  pass.
  **Check:** `src/__tests__/v2/review-round-freeze.test.ts` ("canonicalJson sorts
  object keys and sha256 hashes bytes", "pins git revision: HEAD, implicit scope
  with exclusions, canonical diff incl. untracked", "non-git --paths pins a
  manifest sorted by path", "round >= 5 refuses without owner-continue and pins
  it verbatim with it", "refreeze refuses a different revision and is idempotent
  for an identical one"); `review-round-packet.test.ts` ("pins a git packet:
  hashes, default lanes, canonical packet.md, 0400 inputs, scratch", "refuses
  regeneration of a pinned packet", "refuses foreign files in inputs/",
  "refuses symlinks in the method baseline source", "refuses symlinks already in
  inputs/", "rewrites inputs fresh without reusing existing files", "requires the
  owner decision verbatim in packet.md"); `cli-review-round.test.ts` ("refuses
  regenerating a pinned packet with packet_already_pinned").
- **Rule:** `verify` is fail-closed on tampering of every pinned surface, with the
  two revision checks split: `packet_unchanged` (packet.md bytes),
  `revision_file_unchanged` (revision.json bytes incl. `frozenAt`),
  `revision_target_unchanged` (recomputed head/scope/diffSha256/manifestSha256/
  ownerContinue against `target`, optional `--head`/`--diff-file`/`--paths`;
  `frozenAt` is not recomputed), `inputs_unchanged` (exact file set, sha256,
  regular files, mode `0400`, no symlinks; reasons `input_changed`,
  `input_mode_changed`, `foreign_input`, `input_missing`, `symlink_not_allowed`)
  and `deliver_unchanged` (any `deliver` field refuses). Any FAIL writes
  `verify.json` and refuses before dispatch; `record` runs `verify` first and
  refuses before writing the receipt.
  **Why:** A verdict accepted against tampered bytes is not evidence about the
  frozen revision; the split lets a `frozenAt`-only rewrite be reported without
  blaming the target.
  **Check:** `src/__tests__/v2/review-round-verify.test.ts` ("passes on an
  untouched git round and writes verify.json", "fails packet_unchanged when
  packet.md bytes are tampered", "fails only revision_file_unchanged for a
  frozenAt-only rewrite (split of the two revision checks)", "fails
  revision_target_unchanged when HEAD moves", "fails inputs_unchanged with
  input_changed for tampered input bytes", "fails inputs_unchanged with
  input_mode_changed for a 0400 to 0600 flip", "fails inputs_unchanged with
  foreign_input for an extra file", "fails inputs_unchanged with input_missing
  for a removed file", "fails inputs_unchanged with symlink_not_allowed for a
  symlinked input", "fails deliver_unchanged when the revision carries a deliver
  field", "writes verify.json with failures and refuses with verify_failed");
  `review-round-record.test.ts` ("runs verify first and refuses before writing
  the receipt").
- **Rule:** Closure is address-based and total: `packet.md` must carry
  `## Закрытие замечаний` covering every finding of the previous round by
  `LANE#INDEX` tokens (1-based over `findings[]` of each `review-r(N-1)/<lane>.json`
  named by `receipt.json.lanes`), lines `- <lane>#<index>: ...` (merged
  `- lane1#1, lane2#2: ...` allowed) in the forms `нарушено → исправлено → где
  проверено → evidence`, `исправлено → где проверено → evidence` or `оспорено →
  evidence`; empty evidence after the arrow refuses `closure_malformed_line`; a
  missing previous receipt or a round gap refuses (`round_gap`) before any
  session.
  **Why:** A round must answer every finding by address, not by a vague "done";
  a gap or a missing receipt would silently drop an earlier finding.
  **Check:** `src/__tests__/v2/review-round-closure.test.ts` ("parses all closure
  forms and merged tokens, 1-based", "refuses a missing section and malformed
  lines", "covers every finding 1-based by findings[] order", "refuses when a
  finding is not covered", "fails closed on a missing receipt and on a round
  gap"); `review-round-packet.test.ts` ("closes every finding of the previous
  receipt (fixed and disputed forms)", "refuses when a finding is not covered",
  "refuses round N>1 without the previous receipt").
- **Rule:** Disputes stay open until the raising lane withdraws them, and the
  receipt names its lanes: an `оспорено` line enters `receipt.json.openDisputed`
  and blocks `accepted` until the raising lane withdraws the finding via
  `withdrawnFindings: ["<lane>#<index>"]` in its own `<lane>.json` of a later
  round; withdrawal by another lane does not resolve it. `receipt.json.lanes` is
  `string[]` — the names of the lanes carrying a valid current result, in
  `packet.json.lanes` order; per-lane data stays in `<lane>.json`. `record`
  refuses `accepted` with any finding or an unwithdrawn dispute and folds lane
  results with the pure fan-in of `invariants/fanout.md` (dedupe
  `(file, line ?? 0, problem)`, max severity, defect precedence
  `spec > environment > plan > code`), mapping the round status to `Verdict`
  (`accepted`↔`pass/none`, `needs_changes`↔`changes_requested`,
  `incomplete`↔`blocked`) with priority `needs_changes > incomplete > accepted`
  and no voting.
  **Why:** A disputed finding closed by a different lane would launder the
  dispute; lane names in the receipt keep the closure loop addressable without
  duplicating lane data.
  **Check:** `src/__tests__/v2/review-round-closure.test.ts` ("a disputed finding
  enters openDisputed and blocks accepted", "withdrawal by the raising lane
  resolves the dispute", "withdrawal by another lane does not resolve the
  dispute", "dedupes by (file, line ?? 0, problem) keeping max severity");
  `review-round-record.test.ts` ("refuses accepted with findings", "retains an
  open disputed finding until the raising lane withdraws it", "resolves a
  disputed finding when the raising lane withdraws it", "records accepted when
  every lane passes cleanly and writes the receipt", "refuses round N > 1
  without the previous receipt with missing_receipt", "dedupes identical
  findings across lanes in the verdict", "prefers needs_changes over incomplete
  without voting").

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


---

К индексу инвариантов: [../SYSTEM_INVARIANTS.md](../SYSTEM_INVARIANTS.md).
