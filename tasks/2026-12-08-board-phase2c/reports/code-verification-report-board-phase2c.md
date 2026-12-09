# Code verification — board phase 2c (C10)

**Mode:** PRE-LIVE (static) — §10.1 only. No live/paid calls were made.
**Date:** 2026-12-09
**Verifier:** subagent (verifier role), read-only on source.
**Scope of this report:** static pre-live gate. Live smoke is explicitly pending user `ok` (§10.2) and is recorded below as pending, not as evidence.

## Environment

- Node `v26.13.1`, npm `11.20.0`
- cwd: deus repo root
- `shell`: works. `write`: works (this file).
- Secret scan: report contains no tokens/keys/payloads. No `live-smoke-phase2c.log` exists yet.

## Pre-live commands (§10.1)

| # | Command | Exit | Key number |
|---|---|---|---|
| 1 | `npm run typecheck` | 0 | `tsc --noEmit`, 0 errors |
| 2 | `npm test` | 0 | tests 1157, pass 1157, fail 0, skipped 0, todo 0 (suites 158) |
| 3 | `git diff --check` | 0 | no whitespace/conflict errors |
| 4 | `node --import tsx --test src/__tests__/v2/team.test.ts src/__tests__/v2/card-stack.test.ts src/__tests__/v2/cli-board.test.ts src/__tests__/v2/cli-team.test.ts src/__tests__/v2/card-checkpoint.test.ts src/__tests__/v2/card-lock.test.ts src/__tests__/v2/board.test.ts` | 0 | tests 543, pass 543, fail 0, skipped 0, todo 0 |
| 5 | `node --import tsx --test src/__tests__/v2/pricing.test.ts src/__tests__/v2/registry.test.ts` | 0 | tests 48, pass 48, fail 0, skipped 0, todo 0 |

Logs: `/tmp/opencode/c10/{typecheck,npm-test,targeted-a12,targeted-pricing-registry}.log`.

## Grep-invariants (Rework 2, §10.1)

| Invariant | Command | Result | Status |
|---|---|---|---|
| No inline role resolver | `grep -rn "agentModels\[roleAgent\]" src/v2/team.ts src/v2/card-stack.ts` | empty (exit 1) | OK (expected empty) |
| Single resolver | `grep -rn "resolveStepModel" src/v2/team.ts src/v2/cli.ts src/v2/card-stack.ts` | hits: team.ts:51/740/752/768; cli.ts:43/1202/2538/2644 | OK |
| Mandatory `cardStack.modelFor` | `grep -rn "modelFor" src/v2/card-stack.ts` | hits: 93/601/602/682 (required, throws "modelFor is required") | OK |
| Shared selection helper | `grep -rn "selectedStackTasks" src/v2` | hits: team.ts:939/2745; cli.ts:70/2262 | OK |
| Knownness formula (non-card) | `grep -rn "persistedAgentUsageKnown" src/v2` | hits: team.ts:463/3003 | OK |
| Knownness formula (card) | `grep -rn "recomputeCardKnown" src/v2` | hits: team.ts:276/436/2988 | OK (see note) |
| `beforeSession` required under `maxCost` | `grep -rn "beforeSession" src/v2/card-stack.ts \| grep -i maxCost` | hit: card-stack.ts:2465 (`maxCost !== undefined && beforeSession === undefined`), 2475 error | OK |
| `cost_not_ready` removed | `grep -rn "cost_not_ready" --include='*.ts' src/` | empty (exit 1) | OK (expected empty) |

**Note (not a defect):** the card-side recompute function is named `recomputeCardKnown`
(team.ts:436). The plan's label `recomputedCardKnown` is an adjective; grep for the
actual function name confirms the formula. This matches the earlier clarification and
is not a defect.

## A1–A13 ↔ evidence (static)

Test names below were each found exactly once in the targeted run log and marked `✔`
(543 pass / 0 fail). Source: `grep -Fc` against `/tmp/opencode/c10/targeted-a12.log`.

| ID | Evidence | Status |
|---|---|---|
| A1 | `card-stack.test.ts`: "reserves a pending usage key before the session and completes it"; "covers all eight stack session call-sites" | covered |
| A2 | `team.test.ts`: "applies a completed card entry exactly once after a crash before team.json"; "does not open the next session when team.json cannot be written" | covered |
| A3 | `team.test.ts`: "does not re-apply a key already present in team.json" | covered |
| A4 | `team.test.ts`: "stops the next session when the aggregate cap is reached"; "prior $0.3 at cap $0.5 allows the session"; "prior $0.6 at cap $0.5 stops before claim"; "resume does not double an applied prior" | covered |
| A5 | `team.test.ts`: "never turns an unknown stack cost into zero"; "resume recomputes costKnown=true after a known complete"; "keeps a genuine unknown model unknown for the agent"; "keeps a session-task unknown separate from card knownness"; "keeps the run unknown after a session-task unknown across resume" | covered |
| A6 | `team.test.ts`: "preflights a role model from the profile or stepModels"; "fails before claim when a role model has unknown price"; "preflights every stack role and the effective implementer before claim"; `card-stack.test.ts`: "records the executor model in the ledger" | covered |
| A7 | `team.test.ts`: "refuses a malformed appliedUsageKeys"; "reads a legacy team.json without appliedUsageKeys"; "rejects appliedUsageKeys that have no matching complete card entry" | covered |
| A8 | `team.test.ts`: "runs a session-only selection without stack roles"; "fails before claim for a selected stack card without roles" — these live in team.test.ts (included in targeted run), not cli-board/cli-team as the plan label suggests. `cli-board.test.ts` covers `--board-flow stack/stack_strict` add/set-flow (`creates a session card ... and defaults without it`, stack loop, invalid flow). | covered (location note) |
| A9 | `SYSTEM_INVARIANTS.md` C16 section present (flow/`stack_run`, card-checkpoint lock/CAS/hash guard, resume matrix, appliedUsageKeys exactly-once, per-agent budget, live flow, external merge/accept). `SYSTEM_INVARIANTS.md:500` still `live evidence: planned (C10)` — expected pre-live stub, replaced by C10 after live. `src/v2/README.md` documents 2c cost path. No "2c disabled"/`cost_not_ready` claims. | covered (stub replaced post-live) |
| A10 | Live smoke two cards under $0.5 stop-threshold, model parity, mixed-resume evidence — **NOT RUN**. Awaiting explicit user `ok` (§10.2). | **pending (live)** |
| A11 | `npm run typecheck` exit 0; `npm test` exit 0 (1157/1157); `git diff --check` exit 0. Unit/CLI suites use fake executors (no network); no paid calls observed in unit run. | covered (static; no-network is by construction, not independently measured) |
| A12 | Targeted 2b set (7 files) 543/543 pass; `card-lock.test.ts` "keeps bothWin=0, oneWin=1, torn=0 across 30 racing rounds" passed. Full path, sequential, hash guard, resume, cancel, external merge, `flow=session` parity present in the suite. | covered |
| A13 | `board.test.ts` v7 migration/reopen tests pass: "migrates a v4 board through v6 to v7 ...", "migrates a v5 board to v7 ...", "migrates a v6 board to v7 ...", "reopening a v7 board keeps the version and data unchanged" (`PRAGMA user_version = 7` asserted). `git diff` touches no `src/v2/board*` schema file (0 diff lines) and adds no `ALTER TABLE`/`CREATE INDEX`/`ADD COLUMN`. | covered |

**A8 location note (info, not a defect):** the two selection/guard test names are in
`src/__tests__/v2/team.test.ts` rather than `cli-board`/`cli-team`; they run in the
targeted command #4 and pass. No behavioral gap.

**A11 caveat (info):** "unit/CLI tests make no paid calls" is asserted structurally
(fake executors, no network in tests), not measured with egress capture. Static gate
treats it as satisfied; a future strict check would need network isolation.

## Working-state facts (m4) — captured before writing this report

- `git rev-parse HEAD`: `97dcbd2dc6d35946822fa49400de12379ca68ae5`
- `git status --porcelain`:
  ```
   M SYSTEM_INVARIANTS.md
   M src/__tests__/v2/card-checkpoint.test.ts
   M src/__tests__/v2/card-stack.test.ts
   M src/__tests__/v2/cli-board.test.ts
   M src/__tests__/v2/cli-team.test.ts
   M src/__tests__/v2/team.test.ts
   M src/v2/README.md
   M src/v2/card-checkpoint.ts
   M src/v2/card-stack.ts
   M src/v2/cli.ts
   M src/v2/team-state.ts
   M src/v2/team.ts
  ?? PLAN.md
  ?? SPEC.md
  ```
- `{ git diff; git diff --cached; } | sha256sum`: `7e0bd7a43e0952d8fc8004f3bce1f0c3e7e51e656f68d698bb655ca3ca0c4007`
- Baseline (separate): `352ad5c`. `SPEC.md`/`PLAN.md` are untracked and therefore not in the diff hash.

## VERDICT (pre-live): pass

All §10.1 static gates are green (typecheck, full test, diff-check, targeted A12, targeted
A4/A6 pricing/registry), and all Rework 2 grep-invariants match. No code defect found in
the static gate. Acceptance A10 and the C10 closing (stub replacement) remain open by
design until the live smoke is explicitly approved — this is deferral per §10.2, not a
failure.

## LIVE SMOKE: pending explicit user ok (C10 §10.2)

Not run. No live/paid command was executed and no `live-smoke-phase2c.log` was created.
C10 is not closed. The live smoke requires an explicit textual `ok` from the user for the
$0.5 stop-threshold run on a scratch repo in `/tmp/opencode`; on `ok`, execute §10.3/§10.4
and fill A10 + model-parity + mixed-resume evidence, then replace the `live evidence:
planned (C10)` stub.

---

# C10 §10.3 LIVE SMOKE attempt — 2026-12-09

**Mode:** LIVE (paid). User gave explicit textual `ok`; budget `$0.5` = stop threshold.
**Result: FAIL — environment blocker.** Card 1 never reached `done`; card 2 was not run.
C10 stays open; the `live evidence: planned (C10)` stub was **not** replaced and `PLAN.md`
C10 is **not** marked done.

## Working state (deus, m4) — captured before the report

- Actual `git rev-parse HEAD`: `97dcbd2dc6d35946822fa49400de12379ca68ae5`
- Baseline (separate): `352ad5c`
- `git status --porcelain` (unchanged by the smoke; nothing in deus was merged or edited):
  ```
   M SYSTEM_INVARIANTS.md
   M src/__tests__/v2/card-checkpoint.test.ts
   M src/__tests__/v2/card-stack.test.ts
   M src/__tests__/v2/cli-board.test.ts
   M src/__tests__/v2/cli-team.test.ts
   M src/__tests__/v2/team.test.ts
   M src/v2/README.md
   M src/v2/card-checkpoint.ts
   M src/v2/card-stack.ts
   M src/v2/cli.ts
   M src/v2/team-state.ts
   M src/v2/team.ts
  ?? PLAN.md
  ?? SPEC.md
  ```
- `{ git diff; git diff --cached; } | sha256sum`:
  `7e0bd7a43e0952d8fc8004f3bce1f0c3e7e51e656f68d698bb655ca3ca0c4007`

## Board / run identity

- Scratch repo: `$SMOKE` = `/tmp/opencode/deus-phase2c-smoke-20261209-202008` (git `main`).
- Board team: `smoke` (`team-f46f7b407ae6`).
- Run id / `stack_run`: `run-20261209T172152452Z`.
- card1: `bt-e5ddd879fafe`, `flow=stack`.
- card2: `bt-a8f76fa2177a`, `flow=stack_strict` (added, never run — `backlog`).

## Commands (all from deus root, `--cwd "$SMOKE"`)

- `--help`, `--board` (preflight, exit 0), `--team-add`, `--board-task add` ×2.
- `--team-run --team-name smoke --team-tasks <ID1> --team-parallel 1 --max-cost 0.5` → RC=2.
- card2 steps (`--team-run ... --team-tasks <ID2>`, `spec-ready`, `--resume`): **not executed**
  because card1 failed on an environment blocker (see below).

## Phases observed (card1, from the redacted runner log)

```
discover (architect) → planning (planner) → plan_review (reviewer) →
planning (planner, replan) → plan_review (reviewer) → implementing (implementer-local) → FAILED
```

At `implementing`, the mechanical card `create-root-readme` ran on `implementer-local`
(`bonsai/bonsai#xhigh`) and failed with
`ECONNREFUSED: Unable to connect. Is the computer able to access the url?`.
Board then recorded `blocked`; `card.json` status `failed`, phase `implementing`.

## Environment blocker (root cause)

- `bonsai` provider is configured at `http://127.0.0.1:8080/v1` (`~/.config/opencode/opencode.json`).
- `curl -m5 http://127.0.0.1:8080/v1/models` → `000`, exit 7 (connection refused).
- `ss -ltn | grep 8080` → nothing listening. (A llama-server is up on `:8081` serving a
  different model; `:8080` is down.)
- The planner deterministically produced a **mechanical** card, which is routed to
  `implementer-local` on `bonsai`. With the local provider down, no mechanical card can
  run, so live smoke cannot reach `done`. This is `environment`, not a code or plan defect.

## Sessions & cost (card1, `card.json.usage`)

| # | role | agent | model | sessionId | cost | costKnown |
|---|---|---|---|---|---|---|
| 1 | architect | architect | opencode-go/deepseek-v4.1-flash#max | ses_da42c9273ffeIteEHMhLHrXmph | 0.002645994 | true |
| 2 | planner | planner | opencode-go/deepseek-v4.1-flash#high | ses_da42bfd7fffefrsXRsH6Rs6r7i | 0.003127152 | true |
| 3 | reviewer | reviewer | opencode-go/deepseek-v4.1-flash#max | ses_da42ba926ffeCPUSimMJqiHh2n | 0.004714218 | true |
| 4 | planner | planner | opencode-go/deepseek-v4.1-flash#high | ses_da426bc0effe7lxn4zpCZw6OhL | 0.002716272 | true |
| 5 | reviewer | reviewer | opencode-go/deepseek-v4.1-flash#max | ses_da42672dcffeplDe2vCE7J640l | 0.003700074 | true |
| 6 | implementer | implementer-local | bonsai/bonsai#xhigh | ses_da4232e94ffeFuParnOnmoOG7V | 0 (free model) | true |

- **Actual total: `$0.01690371`, all known (`costKnown=true`).** No unknown, no overrun of
  the `$0.5` threshold (far below it). `leadCost=0`, `leadCostKnown=true`,
  `costCapped=false`.
- `summary.cost=0.01690371`, `summary.costKnown=true`.
- `agentUsage`: architect 0.002645994 (1), planner 0.005843424 (2), reviewer 0.008414292 (2),
  implementer-local 0 (1).
- `appliedUsageKeys` (exactly once, 6 entries): `run-20261209T172152452Z/bt-e5ddd879fafe/1`
  … `/6`. No pending entries after the run (entry 6 completed free), no double-counting.

## Model parity (preflight / executor / ledger)

Runner log `team: step <phase>: model <m>` vs `card.json.usage[].model` match for every
session: architect `#max`, planner `#high`, reviewer `#max`, implementer-local
`bonsai/bonsai#xhigh`. Three-way parity holds (this part of A10 is satisfied by the log).

## Mixed resume (A10, test evidence — not live)

Live polygon is two stack cards; the mixed `session(costKnown=false)` + stack card `--resume`
case is covered by e2e test `keeps the run unknown after a session-task unknown across resume`
in `team.test.ts` (green in the pre-live gate, 543/543 targeted). Recorded as **test evidence,
not live**, per §10.4.

## Merge / accept evidence

None. Card1 failed before `implementing` produced a worktree; no commit, no merge, no accept
(`merged=0`, `review=0`).

## Deliverable check (M7) on final merged branch

```
git rev-parse --abbrev-ref HEAD  -> main
git status --porcelain           -> (empty)
test -f README.md                -> MISSING
test -f NOTES.md                 -> MISSING
git log --oneline -n 5           -> 710e69f smoke: init
```

Both deliverable files are absent; the smoke did not produce the card1/card2 output.

## Final board status

```
[blocked] bt-e5ddd879fafe card1 @main (attempt 1) flow=stack stack=implementing stack_run=run-20261209T172152452Z
[backlog] bt-a8f76fa2177a card2 (attempt 1) flow=stack_strict
```

## Verdict

**FAIL — `environment`.** The paid run executed (6 sessions, `$0.01690371` known) and the
2c ledger/cap/reconciliation behaved correctly, but the live smoke cannot complete because the
`bonsai` local provider on `127.0.0.1:8080` is down, so the mechanical `implementer-local`
session fails with `ECONNREFUSED`. C10 is **not** closed: `live evidence: planned (C10)` stub
left in place, `PLAN.md` C10 not marked done, no `README.md`/`NOTES.md`. Retry requires the
local provider to be up; no deus source was changed.

---

# Live smoke retry — 2026-12-09 (operator `ok`, cloud implementer override)

**Date:** 2026-12-09 (UTC run 17:44–18:00).
**Mode:** LIVE, paid sessions (one run, two cards, `$0.5` stop threshold).
**Verifier:** subagent (verifier role), read-only on deus source.
**Scratch:** `/tmp/opencode/deus-phase2c-smoke-20261209-204338` (nothing merged into deus).

## Working-state facts (m4, captured before this section)

- `git -C deus rev-parse HEAD`: `97dcbd2dc6d35946822fa49400de12379ca68ae5`
- baseline (separate): `352ad5c5db76a7746a223bc3e527aa4b2f80529b`
- `git -C deus status --porcelain`: same 13 modified + 2 untracked (`PLAN.md`, `SPEC.md`) as the pre-live section; unchanged during the smoke.
- `{ git diff; git diff --cached; } | sha256sum`: `7e0bd7a43e0952d8fc8004f3bce1f0c3e7e51e656f68d698bb655ca3ca0c4007`
- deus source not modified by this run.

## Deviation from PLAN §10.3 (approved by operator)

The local `bonsai` provider on `127.0.0.1:8080` is down (the 2026-12-09T20:20 attempt
failed with `ECONNREFUSED`). To route the mechanical implementer onto a working paid
model, **both cards were added with `--board-model opencode-go/deepseek-v4.1-flash#low`**
(the Q5 per-card override). The override forces the paid `implementer` agent; the
implementer sessions therefore ran as **`implementer`**, not `implementer-local`.
`--board` confirms `model=opencode-go/deepseek-v4.1-flash#low` on both cards before the
run. Everything else follows §10.3: one run, `--team-parallel 1`, `--max-cost 0.5` on
every call, two-phase `deus.json`, `awaiting_spec → spec-ready → --resume`.

## Board / run

- team `smoke` = `team-45256ac8c178`, lead_agent `main`
- card1 = `bt-92779b2e6014`, `flow=stack`
- card2 = `bt-6c5e1785f767`, `flow=stack_strict`
- `stack_run` / run id = `run-20261209T174440833Z`

## Commands (all from deus root, `--cwd "$SMOKE"`)

```
deus --help; deus --board
deus --team-add --team-name smoke --team-goal "phase 2c live smoke" --team-lead main
deus --board-task add ... card1 --board-flow stack --board-model opencode-go/deepseek-v4.1-flash#low
deus --board-task add ... card2 --board-flow stack_strict --board-model opencode-go/deepseek-v4.1-flash#low
deus --board
deus --team-run --team-name smoke --team-tasks ID1 --team-parallel 1 --max-cost 0.5
# phase 2 deus.json (readme+notes), commit 49f2014
deus --team-run --team-name smoke --resume RUN_ID --team-tasks ID2 --team-parallel 1 --max-cost 0.5   # RC=2 awaiting_spec
deus --board-task spec-ready --board-id ID2
deus --team-run --team-name smoke --resume RUN_ID --team-tasks ID2 --team-parallel 1 --max-cost 0.5   # RC=1 BLOCKED
```

## Phases / outcome

- **card1:** discover → planning → plan_review (×2 rounds) → implementing → verifying →
  closing → merged → accepted → **`done`**. Merge commit `a1c023a`, gate `passed`,
  branch `deus/t-bt-92779b2e6014-a1-a5ce04840c`.
- **card2:** discover → **`awaiting_spec`** (RC=2, expected) → `spec-ready` → backlog →
  **final `--resume` failed with RC=1** before any session:
  `error: invalid_input: task bt-6c5e1785f767 is assigned to unknown agent "main"; available agents: ...`
- card1 exit RC=2 is "work remains" (card2 still waiting), not a failure.

## Sessions, models, per-session cost (card.json.usage)

card1 — 8 sessions, all `state=complete`, `costKnown=true`,
implementer rows are agent `implementer` on `opencode-go/deepseek-v4.1-flash#low`:

| n | role | agent | model | session | cost |
|---|---|---|---|---|---|
| 1 | architect | architect | opencode-go/deepseek-v4.1-flash#max | ses_da417b137ffeJBtEvvHwJY0erL | 0.003485058 |
| 2 | planner | planner | opencode-go/deepseek-v4.1-flash#high | ses_da416cb96ffe16bfODmC5Qumbh | 0.00228975 |
| 3 | reviewer | reviewer | opencode-go/deepseek-v4.1-flash#max | ses_da416a2deffewrR6J0msa1V55w | 0.003146262 |
| 4 | planner | planner | opencode-go/deepseek-v4.1-flash#high | ses_da4123258ffejzKO2kIcEqVlbl | 0.003175842 |
| 5 | reviewer | reviewer | opencode-go/deepseek-v4.1-flash#max | ses_da411f2f1ffeRbFhj2Zrl9ZMvq | 0.00944997 |
| 6 | implementer | implementer | opencode-go/deepseek-v4.1-flash#low | ses_da40db44cffeCYw390FeLecSJi | 0.003115296 |
| 7 | verifier | verifier | opencode-go/deepseek-v4.1-flash#high | ses_da40d8967ffe1k338fKZaYzOKM | 0.005577948 |
| 8 | implementer | implementer | opencode-go/deepseek-v4.1-flash#low | ses_da40c0f5effepOqB5CBmshfd8E | 0.002997684 |

card1 total = **0.03323781**.

card2 — 1 session (discover), `state=complete`, `costKnown=true`:

| 1 | architect | architect | opencode-go/deepseek-v4.1-flash#max | ses_da40b6678ffe6FbcQyZ5LFEr7y | 0.004028814 |

card2 total = **0.004028814**.

## Cost truth

- `summary.cost = 0.03726662399999999` (== card1 + card2 = 0.037266624)
- `summary.costKnown = true`; `summary.leadCost = 0`; `leadCostKnown = true`; `costCapped = false`
- Actual total: **$0.037266624, every complete entry known**; no unknown, no pending
  after the run, no commitment promise of `≤ $0.5`. Well below the `$0.5` stop threshold.
- `appliedUsageKeys`: 9 entries, each complete key exactly once
  (`run-20261209T174440833Z/bt-92779b2e6014/1..8`, `.../bt-6c5e1785f767/1`); no double count.
- `agentUsage`: architect 0.007513872 (2), planner 0.005465592 (2), reviewer 0.012596232 (2),
  implementer 0.00611298 (2), verifier 0.005577948 (1).

## Model parity

Runner log `team: step <phase>: model <m>` == `card.json.usage[].model` for every session
(discover `#max`, plan `#high`, review `#max`, implement `#low`, verify `#high`, close `#low`).
The override `opencode-go/deepseek-v4.1-flash#low` appears identically in the board
(`model=`), the executor log and the ledger.

## Mixed resume (A10, test evidence — not live)

Covered by `team.test.ts` `keeps the run unknown after a session-task unknown across resume`
(green in the pre-live gate). Recorded as test evidence, not live, per §10.4.

## Merge / accept evidence

card1: `task/claimed → started → stack-attached → submitted → accepted`; merge commit
`a1c023a`; gate passed; README.md on `main`. card2: no commit, no merge, no accept.

## Deliverable check (M7) on final `main`

```
git rev-parse --abbrev-ref HEAD  -> main
git status --porcelain           -> (empty)
test -f README.md                -> present
test -f NOTES.md                 -> MISSING
git log --oneline -n 5           -> 49f2014, a1c023a, 2c441b2, 0d07c09
```

## Final board status

```
[done]    bt-92779b2e6014 card1 @main model=opencode-go/deepseek-v4.1-flash#low (attempt 1) flow=stack stack=closing stack_run=run-20261209T174440833Z
[backlog] bt-6c5e1785f767 card2 @main model=opencode-go/deepseek-v4.1-flash#low (attempt 1) flow=stack_strict stack=planning stack_run=run-20261209T174440833Z
```

## Verdict

**FAIL — `code`.** Card1 completes end to end (8 sessions, merge/accept, `done`), but the
2c acceptance requires card2 `awaiting_spec → spec-ready → resume → done`; the final
resume aborts before claim with `invalid_input: task ... is assigned to unknown agent
"main"`.

Root cause: `board.claim()` stores the claim holder in `assignee`. The team run claims as
the team lead (`leads.get(teamId) ?? fallbackActor` = `main`). The session path treats that
as bookkeeping (`resolveTaskAgent`: `assignee === actor → fallback`), but
`assertStackAvailability` (`src/v2/team.ts`) does not receive the actor and rejects any
non-empty assignee not in the live agent set. On resume, card2's persisted
`assignee="main"` (from the discover claim, not cleared by `spec-ready`) fails the stack
preflight. A re-claim is impossible because the run aborts before `board.claim`.

C10 is **not** closed: `SYSTEM_INVARIANTS.md:500` stub `live evidence: planned (C10)` left
in place, `PLAN.md` C10 not marked `[x]`, no `NOTES.md`. Fix the stack preflight/claim-holder
handling (or clear the claim-holder assignee on `spec-ready`) in a source card, then rerun
§10.3. No deus source was changed by this verification.

**Secret scan:** `.context/live-smoke-phase2c.log` and this section contain no tokens/env/
payloads (the C10 secret pattern is clean; no session payloads,
only ids/costs/phases).

---

# Run 2 — C10 §10.3 live smoke, final (2026-12-09)

**Mode:** LIVE (paid), after C9b claim-holder fix and explicit user `ok`.
**Date:** 2026-12-09 (UTC 18:33–18:57; local 21:33–21:57).
**Verifier:** subagent (verifier role), read-only on source; only this report,
`.context/live-smoke-phase2c.log`, `PLAN.md` C10 checkbox and the
`SYSTEM_INVARIANTS.md` stub line were written.
**Result:** both cards `done`; **PASS**. Run 1 (above) is superseded.

## deus working state (m4, recorded before writing this section)

```
git rev-parse HEAD          -> 97dcbd2dc6d35946822fa49400de12379ca68ae5
baseline (separate)         -> 352ad5c5db76a7746a223bc3e527aa4b2f80529b
git status --porcelain      -> 12 modified (SYSTEM_INVARIANTS.md, src/v2/*.ts,
                               src/__tests__/v2/*.test.ts, src/v2/README.md) +
                               ?? PLAN.md ?? SPEC.md
git diff + diff --cached | sha256sum
                            -> f6d1da5a04ed588e4de5475e72df9608500e261ccd9c087da98b9d79f8381d45
```

No deus source was changed by this verification; nothing was merged into deus.

## Polygon

- Scratch repo: `/tmp/opencode/deus-phase2c-smoke-20261209-213342` (not deus).
- All deus commands run from the deus root with `--cwd "$SMOKE"`; `tsx` resolved
  from `deus/node_modules`.
- `deus.json` two-phase (object `name -> command`): phase 1 `{readme}`; after
  card1, phase 2 `{readme, notes}` (commit `32cea2d`).
- Board: `team-9fffb252faaf` (`smoke`), lead `main`; `stack_run` =
  `run-20261209T183435009Z`.
- card1 = `bt-0da7f6914d52`, `flow=stack`; card2 = `bt-0e3c5f5b2749`,
  `flow=stack_strict`. Both created with
  `--board-model opencode-go/deepseek-v4.1-flash#low` and confirmed as
  `model=<ref>` by `--board` before any paid call.
- One run, `--team-parallel 1`, `--max-cost 0.5` on every invocation.

### Commands

```
deus --help; deus --board
deus --team-add --team-name smoke --team-goal "phase 2c live smoke" --team-lead main
deus --board-task add ... card1 --board-flow stack        --board-model opencode-go/deepseek-v4.1-flash#low
deus --board-task add ... card2 --board-flow stack_strict --board-model opencode-go/deepseek-v4.1-flash#low
deus --board
deus --team-run --team-name smoke --team-tasks ID1 --team-parallel 1 --max-cost 0.5        # exit 2 (card2 waits)
# phase 2 deus.json (readme+notes), commit 32cea2d
deus --team-run --team-name smoke --resume RUN_ID --team-tasks ID2 --team-parallel 1 --max-cost 0.5  # exit 2 awaiting_spec
deus --board-task spec-ready --board-id ID2
deus --team-run --team-name smoke --resume RUN_ID --team-tasks ID2 --team-parallel 1 --max-cost 0.5  # exit 0
```

### Deviation (explicit, same as the successful run-1 deviation)

Local provider `bonsai` on `127.0.0.1:8080` is unavailable, so the mechanical
`implementer-local` route cannot run. Both cards carry
`--board-model opencode-go/deepseek-v4.1-flash#low`; the Q5 override routes
implementation to the paid **`implementer`** agent. All implementer rows in
both ledgers are `agent=implementer`, `model=opencode-go/deepseek-v4.1-flash#low`
— none are `implementer-local`. Everything else follows §10.3.

### Cold-start retry (no spend)

The first card1 `--team-run` aborted before any session with
`error: stack role agent "architect" is not available`: the scoped `agent.list`
for the brand-new directory returned a partial agent list. After the server
warmed up, the same command ran. No session was created, no money spent, board
and card were untouched. Recorded as a warm-up hazard, not a 2c defect.

## Phases

- **card1:** discover → planning → plan_review → planning → plan_review →
  implementing → verifying → closing → merged → accepted → **`done`**
  (merge `d7a39c6`, gate `passed`, cost $0.0311, exit 2 = "work remains").
- **card2:** discover → **`awaiting_spec`** (exit 2, expected) → `spec-ready` →
  planning → plan_review → implementing → verifying → closing → merged →
  accepted → **`done`** (merge `fb7f2a1`, gate `passed`, cost $0.0154, exit 0).
  C9b fix confirmed: the persisted claim-holder `assignee="main"` no longer
  trips `unknown agent` on resume.

## Sessions, models, per-session cost (card.json.usage)

**card1** — 8 sessions, all `state=complete`, `costKnown=true`, implementer
sessions are agent `implementer` on `#low`:

| n | role | agent | model | session | cost |
|---|---|---|---|---|---|
| 1 | architect | architect | opencode-go/deepseek-v4.1-flash#max | ses_da3ea013dffemouaZtpw9kr7O3 | 0.003275298 |
| 2 | planner | planner | opencode-go/deepseek-v4.1-flash#high | ses_da3e97fafffedkeclFj472GiXz | 0.00261027 |
| 3 | reviewer | reviewer | opencode-go/deepseek-v4.1-flash#max | ses_da3e94fc8ffeV4XxsA5J8J5UE5 | 0.004850652 |
| 4 | planner | planner | opencode-go/deepseek-v4.1-flash#high | ses_da3e336b1ffeb9Xeg649EhAOmy | 0.002813082 |
| 5 | reviewer | reviewer | opencode-go/deepseek-v4.1-flash#max | ses_da3e2d8b7ffe3SJ61KH9dfbKOP | 0.007531524 |
| 6 | implementer | implementer | opencode-go/deepseek-v4.1-flash#low | ses_da3e02071ffev3jh23n8PV6qjq | 0.003253446 |
| 7 | verifier | verifier | opencode-go/deepseek-v4.1-flash#high | ses_da3dfecc1ffeSQ6m8OMLepugvV | 0.003653298 |
| 8 | implementer | implementer | opencode-go/deepseek-v4.1-flash#low | ses_da3df0879ffew120XwR23DUK35 | 0.003150234 |

card1 total = **0.031137804**.

**card2** — 6 sessions, all `state=complete`, `costKnown=true`:

| n | role | agent | model | session | cost |
|---|---|---|---|---|---|
| 1 | architect | architect | opencode-go/deepseek-v4.1-flash#max | ses_da3deae1bffek4PbWaNodDZLqH | 0.003745062 |
| 2 | planner | planner | opencode-go/deepseek-v4.1-flash#high | ses_da3dcf025ffep7epNGmo1XDFag | 0.002957244 |
| 3 | reviewer | reviewer | opencode-go/deepseek-v4.1-flash#max | ses_da3dc8d01fferdI2GM6EvdQnoT | 0.003287742 |
| 4 | implementer | implementer | opencode-go/deepseek-v4.1-flash#low | ses_da3d63dd2ffe17dOu4FwNsMVo5 | 0.003294726 |
| 5 | verifier | verifier | opencode-go/deepseek-v4.1-flash#high | ses_da3d5fd30ffencioEYG6le7BDe | 0.002810532 |
| 6 | implementer | implementer | opencode-go/deepseek-v4.1-flash#low | ses_da3d5c884ffeCLTH6wD5cCOysL | 0.00308142 |

card2 total = **0.019176726**.

## Cost truth

- `summary.cost = 0.05031452999999999`; `summary.costKnown = true`;
  `summary.leadCost = 0`; `leadCostKnown = true`; `costCapped = false`.
- Actual known total: **$0.05031453** = card1 0.031137804 + card2 0.019176726.
  No unknown, no pending; 14 complete sessions, 14 unique
  `appliedUsageKeys` (each key once), so no double count.
- `agentUsage`: architect 0.00702036 (2), planner 0.008380596 (3),
  reviewer 0.015669918 (3), implementer 0.012779826 (4), verifier 0.00646383 (2).
- Well below the `$0.5` **stop threshold**; no session crossed it, so no
  one-session overrun to report. No promise of `≤ $0.5` is made.

## Model parity (preflight / executor / ledger)

For every session, the runner line `team: step <phase>: model <ref>` equals
`card.json.usage[].model` (tables above). Implementer sessions use the paid
`implementer` agent and the same `#low` override that the board stored; the
override appears identically in board `model=`, executor log and ledger.
The only non-session line is the `awaiting_spec` summary placeholder
(`agent: build model: opencode-go/hy4-flash-free#high`), which is the base
fallback printed for a parked stack card before a card result exists; the
authoritative card ledger row for that discover session is
`architect / #max`, matching the executor log.

## Mixed resume (A10, test evidence — not live)

Covered by `team.test.ts` `keeps the run unknown after a session-task unknown
across resume` (green in the §10.1 gate: 546 targeted passes). Marked as test
evidence, not live, because the live polygon is two stack cards.

## Final board status

```
[done] bt-0da7f6914d52 card1 @main model=opencode-go/deepseek-v4.1-flash#low (attempt 1) flow=stack stack=closing stack_run=run-20261209T183435009Z
[done] bt-0e3c5f5b2749 card2 @main model=opencode-go/deepseek-v4.1-flash#low (attempt 1) flow=stack_strict stack=closing stack_run=run-20261209T183435009Z
```

## Merge / accept evidence

card1: `task/claimed → started → stack-attached → submitted → accepted`;
merge commit `d7a39c6`; gate `passed`; README.md on `main`.
card2: `task/awaiting-spec → spec-ready → claimed → started → submitted →
accepted`; merge commit `fb7f2a1`; gate `passed`; NOTES.md on `main`.
Both merges are in the scratch repo only.

## Deliverable check (M7) on final `main`

```
git rev-parse --abbrev-ref HEAD  -> main
git status --porcelain           -> '' (empty)
test -f README.md                -> present ("card1 — smoke-test project ...")
test -f NOTES.md                 -> present (NOTES.md with card2 note)
git log --oneline -n 5
  fb7f2a1 Merge deus run-20261209T183435009Z: card2
  f545cd3 deus: card2
  32cea2d smoke: phase 2 checks
  d7a39c6 Merge deus run-20261209T183435009Z: card1
  fad4476 deus: card1
```

## Pre-live gate (§10.1) on the same tree

| Command | Exit | Key number |
|---|---|---|
| `npm run typecheck` | 0 | 0 errors |
| `npm test` | 0 | tests 1160, pass 1160, fail 0 |
| `git diff --check` | 0 | clean |
| targeted `team,card-stack,cli-board,cli-team,card-checkpoint,card-lock,board` | 0 | tests 546, pass 546, fail 0 |
| targeted `pricing,registry` | 0 | tests 48, pass 48, fail 0 |
| Rework-2 grep invariants | — | all as specified (`agentModels[roleAgent]` empty; `resolveStepModel`/`modelFor`/`selectedStackTasks`/`persistedAgentUsageKnown`/`recomputeCardKnown` present; `beforeSession` required under `maxCost`) |

## Verdict

**PASS.** Both acceptance cards reached `done` through the required phases;
C9b claim-holder fix is confirmed live; cost is fully known ($0.05031453), no
unknown, no overrun; M7 deliverable passes on `main`. C10 can be closed.

**Secret scan:** clean (see final scan below) — no tokens, env values or
session payloads; only ids/phases/costs.

## Post-evidence C10 edits (recorded for hash accuracy)

The m4 hash above was taken before the two C10-mandated doc edits. After
replacing the `SYSTEM_INVARIANTS.md` stub (line 500) with the live reference and
marking `PLAN.md` C10 `[x] done`, the working diff hash is:

```
git diff + diff --cached | sha256sum
  -> 1281bac3a64a58f873289ba0afc0d35c1f554522335726ad942107f6d72af320
HEAD -> 97dcbd2dc6d35946822fa49400de12379ca68ae5
git status --porcelain -> same 12 modified + ?? PLAN.md ?? SPEC.md
```

Only the stub line and the C10 checkbox changed; no source file was touched.

## Secret scan (C10 §10.4 pattern)

Running the declared C10 §10.4 pattern over this report and the live log returns
no matches (grep exit 1). The earlier path-shaped hits and the self-referential
pattern text were false positives; the deus root is now written as `$DEUS_ROOT`
in the log. No tokens, env values or session payloads are present.
