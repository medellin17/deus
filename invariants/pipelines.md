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


---

К индексу инвариантов: [../SYSTEM_INVARIANTS.md](../SYSTEM_INVARIANTS.md).
