# Code verification — C1 (task 2026-12-09-board-phase2c-followups)

VERDICT: pass
Defect class: none

## Commands

| Command | Exit | Key number |
|---|---|---|
| `npm run typecheck` | 0 | 0 tsc errors |
| `node --import tsx --test src/__tests__/v2/team.test.ts` | 0 | tests 201 / pass 201 / fail 0 |
| `node --import tsx --test src/__tests__/v2/cli-team.test.ts` | 0 | tests 33 / pass 33 / fail 0 |
| `node --import tsx --test src/__tests__/v2/card-stack.test.ts` | 0 | tests 82 / pass 82 / fail 0 |
| `node --import tsx --test src/__tests__/v2/cli-board.test.ts` | 0 | tests 84 / pass 84 / fail 0 |
| `git diff --check` | 0 | no whitespace errors |
| `npm test` | 0 | tests 1162 / pass 1162 / fail 0 |

## Acceptance / DoD ↔ evidence

- `STACK_STEP_MODELS_IDS = ["discover","plan","plan-review","close"]` — exported from `src/v2/card-stack.ts` (diff +178..184). ✅
- `assertStackAvailability` now prices real ids `discover/plan/plan-review/close/verify` and keeps synthetic `architect/planner/reviewer/implementer/verifier` for dynamic `card-plan-*` / `card-plan-review-*`; implementer is covered by `effective`/`localModel` from `resolveImplementerModel` (`team.ts:618-661/683-717`). ✅
- `cli.ts runTeam`: when `selectedStackTasks.length>0` (`stackTasks`) `validateStepModels(config.stepModels, STACK_STEP_MODELS_IDS→placeholder defs, "stack")` runs before `createOpenCodeClient`; plain `Error` wrapped as `TeamError("invalid_input")`. Revert control: without it the CLI fails later with `stack role agent "architect" is not available`, proving ordering. ✅
- `stepModels` override by real `discover`: unknown price with `--max-cost` → `invalid_input` before claim (`badCalls.length===0`, task stays `backlog`); known override present in executor and ledger (`team.test.ts:5996-6063`). ✅
- Bare `implement`/`verify` rejected as unknown keys (not in `STACK_STEP_MODELS_IDS`); cli-team test uses `implement`. ✅
- `resolveStepModel` precedence untouched (`src/v2/model.ts` not in diff). ✅
- Non-tautology: revert of `realSteps` + cli validation in a `/tmp` copy makes `preflights stepModels override by the real discover step` and `rejects an unknown stepModels key on the team-stack path before claim` fail (plus the updated `fails before claim when a role model has unknown price`). ✅
- Regression `C8 stackModelFor profile/stepModels` green. ✅
- Scope: diff touches only `card-stack.ts`, `team.ts`, `cli.ts`, `team.test.ts`, `cli-team.test.ts`; no README/roles/board.db/formats. C2–C5 untouched (C2 `?? stackModelFor` fallback still present at `team.ts:1567`, as expected for a separate card). ✅

## Observations (minor/info, non-blocking)

- `assertStackAvailability` builds the real-id set as a local `realSteps` array in `team.ts` instead of consuming an exported def/id set from `card-stack.ts` (PLAN C1 "один источник id/agent"; SPEC design brief rejects duplicating the role→step mapping). Behavior is correct today; residual drift risk if card-stack ids/agents change.
- Real `close` step carries `.model = resolveImplementerModel(...)`, while the preflight synthetic `{id:"close"}` has no `.model`; with `config.modelProfile` always set on the CLI stack path and no `stepModels.close`, preflight prices `close` via profile while runtime resolves via `resolveImplementerModel`. Not exercised by tests; cap is a stop threshold (one-session overshoot tolerated). Worth a follow-up if close price precision matters.
