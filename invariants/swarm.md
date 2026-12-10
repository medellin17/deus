# Swarm инварианты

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


---

К индексу инвариантов: [../SYSTEM_INVARIANTS.md](../SYSTEM_INVARIANTS.md).
