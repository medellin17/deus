# Runtime инварианты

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

## Runtime R4 — conductor tool surface

- **Rule:** Every handler of the conductor tool surface refuses a caller whose `ctx.sessionID` is not the conductor session: `isError`, one `refused` event, no state change and no operation body.
  **Why:** The MCP surface is visible to every session in the directory (spike 2026-12-20), so the handler is the only border between the model and the runner.
  **Check:** `handleConductTool` (`src/v2/conduct-tools.ts:974-992`); `src/__tests__/v2/conduct-tools.test.ts` "refuses a call from another session and records only that", "refuses a call without a session id".

- **Rule:** The surface is exactly eight tools (`spawn`, `send`, `wait`, `observe`, `result`, `cancel`, `needs_person`, `plan_update`); `accept` and `steer` do not exist.
  **Why:** Acceptance belongs to the runner's gate, and live mid-turn intervention belongs to the human (SPEC §7).
  **Check:** `CONDUCT_TOOL_NAMES` (`src/v2/conduct-tools.ts:37-46`); `conduct-tools.test.ts` "exposes exactly the eight spec tools and no accept/steer".

- **Rule:** Mutating handlers run check-then-act under one conductor mutex (validation is repeated under it); long operations do not hold the mutex, and their result is committed only when `child.generation` did not move.
  **Why:** The MCP server does not promise sequential handler calls; without serialization two checks pass on the same stale state, and a cancel during a gate would otherwise land stale evidence.
  **Check:** `createConductLock` (`src/v2/conduct.ts:308`), `handleConductTool` (`conduct-tools.ts:1012`); `conduct.test.ts` "serializes overlapping sections in arrival order", "lets exactly one of two parallel change spawns through"; `conduct-tools.test.ts` "runs an authorized mutating call under the lock", "does not take the lock for a read-only call".

- **Rule:** At most one non-terminal `change` child: `spawn`, `send` and `result` refuse while another change child is in `starting`, `running`, `idle` or `gating`.
  **Why:** Two change children write one worktree and the gate would judge a moving tree (SPEC §6, one writer per tree).
  **Check:** `assertNoOtherChangeChild` (`conduct-tools.ts:641-657`); `conduct-tools.test.ts` "refuses a second non-terminal change child on spawn", "refuses send to an idle change child while another change child is starting", "refuses result of a change child while another change child is starting"; `conduct.test.ts` "lets exactly one of two parallel change spawns through".

- **Rule:** Unknown cost is never zero: with `--max-cost` an unknown price or unknown spend refuses before paid work, at most one paid child turn is in flight at a time, the cap is re-checked after each `wait` records a child turn, and a turn that survived a runner restart is attributed from its persisted baseline or recorded `costKnown:false`.
  **Why:** A zero-coerced unknown or an unattributed resumed/concurrent turn lets the cap be bypassed (SPEC §6, fail-closed cost).
  **Check:** `checkConductCap`/`checkConductCapAfterTurn`, `assertOnePaidChild`, `recordResumedTurn`, `recordConductorTurn`; `conduct-tools.test.ts` "with --max-cost refuses a second in-flight paid child turn", "refuses a spawn when the model price is unknown at cap"; `conduct.test.ts` "records a resumed child turn's cost from the session delta instead of dropping it", "records a resumed child turn with unknowable cost as unknown, never zero", "keeps an unreported conductor cost unknown instead of zero".

- **Rule:** A `needs_person` mapped to wait writes a `waiting` snapshot, ends the turn and exits 2; class 1 always waits; while waiting every tool except `observe` is refused under the conductor mutex (not only by the loop's phase check); an answer is delivered at most once per waiting id and only with the same sha256 text; a runner-origin waiting is answered by re-basing the contract hashes, never by delivering the text.
  **Why:** The human owns the decision, an idempotent retry must not deliver a second, different answer under the same stable prompt id, and a parallel tool call must not spawn/accept work after the waiting snapshot exists.
  **Check:** `NEEDS_PERSON_TABLE`/`decideNeedsPerson`, `assertNotWaiting` in every `checkConductCall` case except `observe`, answer path; `conduct-tools.test.ts` "refuses every tool except observe while waiting, including at the tool boundary"; `conduct.test.ts` "maps all nine cells of the waiting × autonomy table", "keeps class 1 for the human even at auto", "delivers the answer to the same session after a restart", "does not deliver the same answer twice", "refuses a different answer for the same waiting id", "refuses every other tool once waiting", "re-bases the contract on a runner waiting without sending the text".

- **Rule:** `SPEC.md` and `PLAN.md` hashes are recorded at start (missing fields are re-filled on resume); `plan_update` is the only legal write (fixed `<workDir>/PLAN.md`, no path argument, size-capped) and moves the PLAN hash; `PLAN.md`/`SPEC.md` edits are denied in the child overlay and policy loop, and `observe` applies the same realpath containment (a symlink out is not read); a mismatch suspends the run into a runner waiting, and result, closing → done, apply and the final gate refuse on it (both worktree and merged project tree for the final gate).
  **Why:** The contract belongs to the human; a child, shell edit or symlink must not be silently accepted or leak files outside the tree.
  **Check:** `contractChanges`/`assertContractsUnchanged`, `resolvePlanTarget` in `observe` too, `runConductFinalGate`; `conduct-tools.test.ts` "throws ContractChangedError for an external edit of either contract file", "stops the run in a runner waiting on an external contract edit", "keeps the same contract paths in the overlay and the policy matchers", "observe refuses a PLAN.md symlink that resolves outside the run directory"; `conduct.test.ts` "re-fills each missing contract hash on resume instead of leaving a file unguarded".

---

К индексу инвариантов: [../SYSTEM_INVARIANTS.md](../SYSTEM_INVARIANTS.md).
