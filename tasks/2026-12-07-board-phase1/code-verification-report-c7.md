# Code verification — C7 (CLI phase 1: `await-spec`, `spec-ready`, help)

> Scope: C7 only, PLAN `Status: accepted — phase 1`, SPEC §5.3, §5.4, §9 (CLI).
> HEAD: `60c3c8f` + uncommitted C1–C7.
> Method: read-only + test/typecheck runs + manual smoke in `/tmp/opencode/c7smoke`.
> Code/tests/SPEC/PLAN not modified; nothing committed.

## Verdict

**pass**

Defect class: none

## Commands run (evidence)

| # | Command | Exit | Result |
|---|---|---|---|
| 1 | `npm run typecheck` | 0 | `tsc --noEmit` clean |
| 2 | `node --import tsx --test src/__tests__/v2/cli-board.test.ts src/__tests__/v2/cli-team.test.ts` | 0 | `tests 78`, `suites 8`, `pass 78`, `fail 0` |
| 3 | `npm test` (full) | 0 | `tests 825`, `suites 122`, `pass 825`, `fail 0` |
| 4 | `git diff --check` | 0 | no whitespace errors |
| 5 | `git status --porcelain` | 0 | only C1–C7 files + new `SPEC.md`, `PLAN.md`, `board-graph.ts`, `board-ready.ts` |

Tail of full run: `ℹ tests 825 / ℹ pass 825 / ℹ fail 0`.
Tail of targeted run: `ℹ tests 78 / ℹ pass 78 / ℹ fail 0`.

## Acceptance C7 — checked by test + manual smoke

| Criterion | How verified | Result |
|---|---|---|
| `--board-task await-spec` from `backlog` → `awaiting_spec` | `cli-board.test.ts:1114`; manual smoke: `task: bt-… status: awaiting_spec`, row `status=awaiting_spec`, events `task/created → task/awaiting-spec` | PASS |
| `--board-task spec-ready` from `awaiting_spec` → `backlog`, `attempt` unchanged, no file/hash | `cli-board.test.ts:1149` (attempt 2→2); manual smoke: `status=backlog`, `attempt` unchanged, `claim_token/lease_until/execution_ref` all `null`; `board.ts:886-911` touches only DB columns, no file/model/session | PASS |
| Forbidden transitions | `cli-board.test.ts:1197`: `await-spec` on `running`/`blocked` and `spec-ready` on `backlog` → exit 1 `invalid_transition`; manual: repeat `await-spec`, repeat `spec-ready` → `invalid_transition`. Code `board.ts:862` / `:890` allows only `backlog`/`awaiting_spec`, so `claimed/review/done/cancelled` also fail closed | PASS |
| No board / no task → `not_found`, `.deus` not created | `cli-board.test.ts:1268`; manual: both actions on empty dir → `error: not_found: board is not created yet`, exit 1, `.deus` absent. Missing task on existing board → `not_found`, exit 1 | PASS |
| Help = phase 1 actions/flags only | `cli-board.test.ts:1309`; manual `--help` grep: `--board-task …|await-spec|spec-ready`, `--board-graph`, `--board-status`, `--board-team`, `--board-message`, `--json`; `grep board-flow|stack_run` → no match (exit 1) | PASS |
| `--board-flow` absent | grep `src/`: only test negative assertion (`cli-board.test.ts:1321`); no source usage. Manual help grep no match | PASS |
| `--board-graph --board-status awaiting_spec` after v6 | `cli-board.test.ts:1344`; manual: one node `[awaiting_spec]`, `ready (0)`, node ready=false, edges empty, mermaid ID `n0` | PASS |
| Conflicts | `cli-board.test.ts:1325` covers `--board`, `--board-graph`, `--board-message`, `--team-run`, `--wake*`, `--swarm`; manual `--board`+`--board-task` and `--team-run`+`--board-task` → exit 1 `invalid_input` | PASS |
| Errors are `error: <code>: <text>`, exit 1, no stacktrace | manual outputs / test assertions show formatted errors only | PASS |
| JSON has no `flow` field | manual `--board-graph --json`: team keys `teamId,name,status,nodes,edges,layers,ready,waiting,unresolved,cycles,missingDependencies`; no `flow` on team or nodes; `version=1`, `boardCreated=true` | PASS |

## Boundaries / regressions

- **C8 not started:** `git status` shows no changes to `src/v2/README.md` or `SYSTEM_INVARIANTS.md`.
- **C9 not started:** `.context/code-verification-report-board-phase1.md` absent.
- **C1–C6 not broken:** full suite 825/825 green; targeted board/team CLI 78/78 green; typecheck 0.
- **SPEC/PLAN otherwise untouched:** `SPEC.md` still `Status: confirmed`; `PLAN.md` C1–C7 `[x]`, C7 notes `[x]`; C8/C9 have no done status.
- **No scope creep in read path:** `showBoard`/`--board-graph`/`--board-message` open read-only; `await-spec`/`spec-ready` probe read-only before writable open, so missing board is `not_found` without `.deus` creation (`cli.ts:1525-1551`, `cli.ts:1575-1596`).
- **Single writer preserved:** transitions/events live in `Board.awaitSpec`/`Board.markSpecReady`; CLI only calls them and prints status.

## Passes

- All C7 acceptance points listed above pass with command/test evidence.
- Typecheck, targeted tests, full test, `git diff --check` all exit 0.
- Manual smoke reproduces park → board `awaiting spec` block → graph filter → `spec-ready` → backlog with same attempt.

## Not verified (and why)

- No paid/live `/team-run` or model calls (explicitly out of scope; unit/integration is the gate for C7).
- C8 README/C15 wording and C9 end-to-end smoke are not verified here — C8/C9 are not started and out of C7 scope.
- Manual smoke used a temporary project in `/tmp/opencode/c7smoke`; the repo's pre-existing `.deus` (dated Nov 2026) was not used or modified.

## Findings

- `[Critical]`: none.
- `[Major]`: none.
- `[Minor]`: help line `--board-message` says "needs --board-id, --board-actor" while `--board-actor` is optional (defaults to `main`). Cosmetic wording only; not a C7 acceptance defect.
