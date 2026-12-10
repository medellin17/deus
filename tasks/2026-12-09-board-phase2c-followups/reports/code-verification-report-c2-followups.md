# Code verification — C2 (S2): `cardStack.modelFor` обязателен

- Task: 2026-12-09-board-phase2c-followups
- Card: C2 = S2 (`PLAN.md` §C2, `SPEC.md` S2/A2/D2)
- Base: HEAD `91d1b52`, branch `master`
- Verdict: **pass**
- Defect class: **none**

## Изменения, проверенные в C2

- `src/v2/team.ts:153` — `CodingTeamOptions.cardStack.modelFor` теперь required
  (нет `?`).
- `src/v2/team.ts:1567–1573` — runtime-guard: `typeof cardStack.modelFor !== "function"`
  → `TeamError("invalid_input", "stack card <id> requires cardStack.modelFor before claim")`
  **до** `board.claim` (guard на 1567, claim на 1583), до `readCard` (1641),
  worktree, `board.start`, `initCard`.
- `src/v2/team.ts:1573,1574,1829` — одна ссылка `modelFor` идёт и в
  `assertStackAvailability` (preflight), и в `runCardStack` (executor).
- Fallback `?? stackModelFor(options)` удалён (grep — `NONE`).
- `stackModelFor` и precedence (`model.ts`) не изменены (в diff отсутствуют).
- CLI уже передаёт резолвер: `src/v2/cli.ts:2307`
  `cardStack = { agents, executor, modelFor }`.

## Команды → exit → ключевое число

| Команда | exit | Ключевое число |
|---|---|---|
| `npm run typecheck` | 0 | 0 ошибок `tsc --noEmit` |
| `node --import tsx --test src/__tests__/v2/team.test.ts` | 0 | tests 202, pass 202, fail 0 |
| `node --import tsx --test src/__tests__/v2/card-stack.test.ts` | 0 | tests 82, pass 82, fail 0 |
| `node --import tsx --test src/__tests__/v2/cli-team.test.ts` | 0 | tests 33, pass 33, fail 0 |
| `git diff --check` | 0 | нет whitespace-ошибок |
| `npm test` | 0 | tests 1163, pass 1163, fail 0 |
| grep `?? stackModelFor` в `src` | n/a | NONE |
| grep `modelFor?` в `team.ts` | n/a | NONE |

## DoD (A2) ↔ evidence

- **typecheck 0** → `npm run typecheck` exit 0.
- **нет `?? stackModelFor`** → grep literal: `NONE`.
- **required в типе** → `modelFor:` без `?` (team.ts:153); grep `modelFor?`: `NONE`.
- **вызов без `modelFor` → `invalid_input` до claim** → guard 1567 < claim 1583;
  тест `fails before claim when cardStack.modelFor is missing` зелёный
  (`TeamError invalid_input`, `/requires cardStack\.modelFor before claim/`).
- **preflight и card-stack — одна функция** → `const modelFor = cardStack.modelFor`
  (1573) передаётся в `assertStackAvailability` (1574) и `runCardStack` (1829).
- **все call sites обновлены** → typecheck 0; единственный production-конструктор
  `cardStack` — CLI:2307 с `modelFor`; 79 литералов `cardStack:` в `team.test.ts`
  компилируются.

## Non-tautology / regression control

Откат guard в `/tmp`-копии на прежний `const modelFor = cardStack.modelFor ??
stackModelFor(options)`:

- `node --import tsx --test --test-name-pattern="fails before claim when
  cardStack.modelFor is missing" ...` → exit 1,
  `AssertionError: Missing expected rejection`.

То есть тест реально пинит guard, а не тавтологичен.

## Scope

- Diff не трогает `src/v2/README.md`, `src/v2/model.ts`, `board.db`/форматы,
  `flow=session`, gate/merge/accept; новых флагов/exit-кодов нет.
- В рабочем дереве также присутствуют изменения C1 (`STACK_STEP_MODELS_IDS`,
  CLI-валидация `stepModels`, `realSteps` в preflight) — это объявленная
  зависимость C1→C2; их тесты зелёные. C3–C5 в этом diff не реализованы и не
  затронуты.

## Наблюдения (minor/info, не блокер)

- `src/v2/team.ts:768` docstring `stackModelFor` всё ещё говорит «`cardStack.modelFor`
  is the test/C8 seam; when absent this is the canonical constructor». После C2
  «when absent» неверно: отсутствие — ошибка. Комментарий стоит обновить, но на
  поведение не влияет.
