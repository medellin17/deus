# Pipeline agents и verification gate — инварианты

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

## Orchestration C12 — mission contract (auto)

- **Rule:** An auto run with a mission executes no step session until the contract body, `mission.approval.json` and the `run.json.mission` binding (`{id, schemaVersion, contractVersion, hash}`) agree on the sha256 of the body's exact bytes, judged from the snapshot taken on start/resume; on `unapproved` or `mismatch` the run is `waiting` (CLI exit 2) before the planner; on a fresh run (no binding yet) the hash binding (`contractVersion: 0`, current body hash) is already saved, while an existing binding is kept as-is (version and hash unchanged). A body changed mid-run (between the gate and the first change) is detected only on the next resume, not instantly. A present but malformed binding, a missing body file, an invalid contract (strict v1 schema, unknown fields rejected, size over the 65 536-byte limit refused on `stat` before reading, duplicate JSON keys invalid) or a changed mission `id` is a named error before sessions, not `waiting`.
  **Why:** A silently swapped or reformatted goal must never steer paid steps; without the saved binding (v0 on a fresh run) and the start/resume snapshot there is nothing to resume against, and mid-run edits are the accepted minimum-A limitation (see the `src/v2/docs/pipelines.md` mission section).
  **Check:** `mission.test.ts` (validation, hash of exact bytes, duplicate-key scanner, 65 536 limit, gate table), `pipeline.test.ts` (fresh run without approval: 0 executor calls, `waiting`, binding v0; byte change: `waiting/mismatch`), `cli-mission.test.ts` (exit 2 and resume command).

- **Rule:** Only a human approves: the runner writes `mission.approval.json` (sibling of the body, outside the hashed bytes) solely on `--resume --approve-mission`, and the bound `contractVersion` is the only acting version — first approval is 1, each approval of a changed body increments it by exactly 1, and no jump, downgrade or resurrected superseded body can act. The flag alone does not clear a block; a deleted/corrupt approval at an approved version waits until re-approval re-issues that version. An approved new version on resume does **not** replan an existing plan: the planner runs only when no plan exists yet, so the run finishes the old plan and the new contract is seen by the gate and by the next planless run.
  **Why:** Approval is the human's act, not the agent's; letting the approval file, the body or a copied older version silently become current would defeat the contract, and replanning mid-run would replace steps the human already approved.
  **Check:** `mission.test.ts` gate-counter table (adoption only for the idempotent repeat and the `Va = Vb + 1` crash window; copied-folder pair goes to rule 3, `Vb + 1`; deleted approval at v1 ⇒ `waiting` without flag, reissue v1 with flag, rule 2), `pipeline.test.ts` (approve on resume ⇒ v1, changed byte + flag ⇒ v2), `cli-mission.test.ts` (`--approve-mission` requires `--resume`, resume command carries the flag).

- **Rule:** `load_bearing: true` together with `status: "unverified"` in the start/resume snapshot blocks the first change step (checkpoint `before_first_change`, `waiting`, exit 2); analyze steps and the planner may run, and the approve flag without a body status fix returns the same `waiting`. The contract expands no rights and creates no runtime stops: there is no executor enforcement of `workspace`/`protected_surfaces` (validation and planner visibility only, marked “only narrows”), step permissions and agents are identical to a missionless run, analyze stays read-only, mission `budgets` are declarative, and the acting cost cap stays the project `--max-cost`/`deus.json.maxCost`.
  **Why:** An unverified load-bearing assumption must stop the first write, not surface after it; rights the contract cannot grant and budgets it cannot enforce must not be pretended to be enforced.
  **Check:** `pipeline.test.ts` (analyze runs, change gets no session, flag without fix still waits, fixed status + flag proceeds; permissions/agents of mission vs no-mission runs deep-equal, unknown-cost mission budget does not stop, project cap still does), `planner.test.ts` (contract section rendered in the `BEGIN/END MISSION DATA` frame, budgets shown as declaration, analyze read-only), `config.test.ts` (`deus.json.mission` pointer only).

- **Rule:** A mission applies only to the auto pipeline: an explicit `--mission`/`--approve-mission` with any non-auto path (explicit/config/state pipeline, `--from-plan`, `direct`, static, stack, early-return smoke/swarm/team/board/wake modes, `--plan-only`) is refused before sessions; `deus.json.mission` without the flag is simply not applied outside auto (except `--plan-only`, which refuses it too). A run without a mission, and a legacy checkpoint without the `mission` field, behave exactly as before.
  **Why:** Stack and the other paths have their own approval/plan mechanics; a silently ignored or half-applied mission flag would look applied while steering nothing.
  **Check:** `cli-mission.test.ts` spawn table covering explicit stack/build/direct pipelines, `--from-plan`, config-selected stack, stack resume with `--mission`/`--approve-mission`, the early-return modes with `--mission` (smoke/swarm/team-run/team-add/board/board-graph/board-task/board-message/board-from-plan/wake/wake-status) plus `--smoke --resume --approve-mission`, and `--plan-only` via flag and via config, `config.test.ts` pointer parsing, `pipeline.test.ts` legacy checkpoint without `mission` resumes as before.

## Orchestration C25 — Pipeline DAG (кирпич 2)

- **Rule:** A DAG plan `{goal, nodes}` (`PlanNode`: `id`, `agent`, `mode`, `task`, `dependsOn`, `join`) is accepted only through `--from-plan <file>` (or `--resume` of an already-started DAG run); validation is fail-closed before the first session: only these node keys (unknown keys such as `acceptance` are rejected), `join` is required exactly for ≥2 parents and forbidden below it, `join` (both `concat` and `synthesize`) only for `mode:"analyze"`, the agent must exist in the live `agent.list` (case-insensitive, normalized to canonical), ≤16 nodes, unique kebab ids ≤40, no cycles/self/unknown `dependsOn`, no `duplicate ids` inside one `dependsOn`, `task` ≤4000 chars, and every `change` node must have an `analyze` descendant.
  **Why:** A half-valid graph or a silently ignored node key would steer paid sessions with the wrong shape, and the live list is the only authority on agents; an invalid graph must cost zero sessions and zero service calls.
  **Check:** `src/__tests__/v2/pipeline-dag.test.ts` (validation plus negative cases: duplicates, cycle, unknown key/agent/dependency, join rules, 17 nodes, change without an analyze descendant), `src/__tests__/v2/cli-pipeline-dag.test.ts` (exit 1 before service/session: cycle, unknown key, `steps`+`nodes` mix, bad `--dag-parallel`).

- **Rule:** `analyze` nodes always run with `READ_ONLY_RULES` — rights are assigned by code, never by the plan; analyze waves run in parallel up to the cap `--dag-parallel` (integer 1..5, default 3; valid only with a DAG plan, forbidden with `--resume`, which keeps the checkpoint's cap), while a ready `change` node runs alone as the whole wave (no analyze beside it) with gate/`requireChanges`/mission-gate as in the linear loop; one worktree per run, changes stay in it and are applied once at the end by the existing `applyRun`.
  **Why:** Read-only fan-out is the layer's promise, so a node must not add agents or rights; two `change` writers in one worktree are a conflict generator, not parallelism, until an interface milestone exists.
  **Check:** `src/__tests__/v2/pipeline-dag.test.ts` (`planNodeToStep`: analyze gets `READ_ONLY_RULES`, change gets gate/requireChanges), `src/__tests__/v2/pipeline-dag-run.test.ts` (max concurrent === 3 at the cap with a barrier, the 4th ready branch waits, change runs alone, two changes strictly sequential, gate retry).

- **Rule:** `join:"concat"` is a deterministic code node: it waits for all parents, writes the concatenation of the parents' artifacts in `dependsOn` order as `## <id>` sections, starts no session and costs 0; `join:"synthesize"` is an ordinary `analyze` node after all parents that receives the same concatenation in `{prev}` — a separate verifiable step, never an LLM aggregation of verdicts (verdict aggregation stays code).
  **Why:** Verdict fan-in is deterministic merge code (`DESIGN-FANOUT.md` «aggregate — код»); an LLM fan-in would make the join irreproducible, and a text synthesis needs its own validated step with the parents' artifacts in context.
  **Check:** `src/__tests__/v2/pipeline-dag-run.test.ts` (concat: executor not called for the join, cost 0, artifact is the concatenation; synthesize: one call after all parents, prompt contains `## <parent-id>` sections in `dependsOn` order).

- **Rule:** Fail-closed: a `failed` node blocks all its transitive descendants (`blocked`, no sessions, no artifacts) while independent branches finish to terminal, and the run ends `failed` listing the failed/blocked ids; abort marks in-flight nodes `interrupted`. Node state lives in `run.json` keyed by `id` (`RunState.nodeStatus`; executions in `state.steps` with `stepId = id`, a sparse array): resume skips `succeeded` without a session, repeats `failed`/`interrupted`, and recomputes `blocked` from the parents.
  **Why:** Until a Steward exists, fail-closed is the policy — a broken branch must not drag the whole DAG down, and resume must not repeat succeeded nodes nor resurrect blocked ones without their parents.
  **Check:** `src/__tests__/v2/pipeline-dag-run.test.ts` (failed branch → children blocked with 0 calls, independent branch finishes, resume after abort/failure with `step-skip` for succeeded, `nodeStatus` keyed by id).

- **Rule:** Artifacts are `step-<id>.md` and `step-<id>-attempt-N.md` on gate retries (no index; indexed `step-NN-<id>.md` stays for linear plans); cost is per node (`concat` = 0), `--max-cost` is enforced between waves on the finished wave total (unknown cost plus a cap is refused before the first session), and `run.md` lists every node (id, status, cost, artifact); a run without a DAG plan behaves exactly as before — linear `{goal, steps}` plans, static `build/fix/audit` pipelines and stack fan-out A/B/C1 are unchanged.
  **Why:** Index-keyed state and artifacts break when the plan shape changes; a cap judged inside a node is already overshot, so it must judge the completed wave, and backward compatibility is an acceptance criterion.
  **Check:** `src/__tests__/v2/pipeline-dag-run.test.ts` (artifact names, per-node cost in `run.json`, `--max-cost` between waves, `cost=unknown` output, `run.md` node table), `src/__tests__/v2/pipeline.test.ts` (unchanged; linear and static paths stay green).

---

К индексу инвариантов: [../SYSTEM_INVARIANTS.md](../SYSTEM_INVARIANTS.md).
