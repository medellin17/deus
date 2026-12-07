# C9 phase 2a — независимая верификация

> Task: `2026-12-07-board-phase2` — карточка C9
> Baseline: HEAD `9e1a07c` + незакоммиченные C1–C9
> Дата: 2026-12-07
> Режим: только чтение и запуск проверок; код/тесты/SPEC/PLAN не менялись
> SPEC: `Status: confirmed`, §3.4, §6, §8.2, §9.3, §11.4–11.5 (2a)
> PLAN: `Status: accepted — phase 2a`, C9 `[x]`

## Вердикт

**pass**

```text
Defect class: none
```

Реализация C9 соответствует карточке и acceptance `SPEC.md` для 2a. Все
executed-проверки зелёные: typecheck 0, targeted 142/142, полный набор 972/972,
`git diff --check` 0, независимый fake-executor smoke 32/32.

## Команды, exit codes, числа

| # | Команда | Exit | Результат |
|---|---|---|---|
| 1 | `npm run typecheck` | 0 | `tsc --noEmit`, без диагностик |
| 2 | `node --import tsx --test src/__tests__/v2/team.test.ts src/__tests__/v2/cli-team.test.ts` | 0 | `tests 142`, `suites 14`, `pass 142`, `fail 0` |
| 3 | `npm test` | 0 | `tests 972`, `suites 138`, `pass 972`, `fail 0` |
| 4 | `git diff --check` | 0 | whitespace-ошибок нет |
| 5 | `node --import tsx /tmp/opencode/c9-smoke.mts` | 0 | независимый smoke: `total 32`, `failed 0` |

Сырые хвосты: `/tmp/opencode/c9-target.log`, `/tmp/opencode/c9-full.log`,
`/tmp/opencode/c9-smoke.out` (эфемерные). Тесты и smoke используют fake
executor и временные git-репозитории в `/tmp/opencode`; платных/live-сессий нет.

## Соответствие acceptance C9 (SPEC §3.4/§11, PLAN C9)

| Пункт C9 | Evidence | Итог |
|---|---|---|
| Полный fake-путь discover → auto-approval → planning → review pass; board `blocked` reason «plan accepted; implementing is stage 2b»; card `implementing/blocked`; implementing-сессий нет; card записан один раз | Smoke A1–A5: calls ровно `["discover","plan","plan-review"]`; board `blocked`, reason совпал; card `phase=implementing`, `status=blocked`; `usage.length=3`; attach-событий 1, block-событий 1. Тест `team.test.ts:3213` (прошёл). В `team.ts:878-906` ветка `plan_accepted` делает только `board.block` и не вызывает `writeCard`; C7 пишет пару одной записью | pass |
| Crash между C7 pass и C9 `board.block`: recovery блокирует, `retry` → backlog, 2a early-skip без сессий | Smoke B1–B5: board `running` + card `implementing/blocked` → recovery `board.block`, calls 0, байты card не изменились, board `blocked` reason 2b, exit 2. Тест `team.test.ts:3269` | pass |
| `retry` discover/planning: нормализация `blocked → running`, без дублей discover/planner | Тесты `team.test.ts:3314` (`calls = discover,plan,plan-review`, discover один раз) и `:3337` (`calls = plan,plan-review`, discover не повторён), оба прошли | pass |
| Повторный прогон после pass: сессий нет, план не перепланируется | Smoke A10–A12: calls 0, hash card не изменился, новых block-событий нет, exit 0 (карточка уже `blocked` и не выбирается). Тест `team.test.ts:3257` | pass |
| `--resume` с тем же `runId`: завершённые фазы не повторяются | Тест `team.test.ts:3372` прошёл: calls 0, card hash тот же, board `blocked` 2b, exit 2 | pass |
| `retry` → **новый** run B использует `stack_run=A`, второй card не создаётся | Smoke B6–B9: после `retry` board `backlog` + `stack_run=run-smokeC`; run B не открыл сессий, `stack_run` остался A, card hash тот же. Тест `:3269` (вторая половина) | pass |
| `reset-stack`: `blocked → backlog`, `stack_run=NULL`, новый run создаёт новый `stack_run`/каталог, старый card — evidence | Smoke A13–A16: `backlog` + `stackRun=undefined`; run B дал `stack_run=run-smokeB`, card B `implementing`; hash старого card A не изменился; exit 2. Тест `team.test.ts:3403` | pass |
| `team.json`: `summary.cost=0`, card-сессии не агрегируются, `appliedUsageKeys` отсутствует, `costKnown=false` при пустом ledger | Smoke A6–A8, B10: `summary.cost=0`, `summary.costKnown=false`, `appliedUsageKeys === undefined`, у task-записи нет поля `cost`. Тесты `:3179-3187`, `:3246-3255`. В `src/v2` `appliedUsageKeys` не встречается вовсе (grep) | pass |
| Exit codes: staging blocked → 2, awaiting_spec → 2, инфраструктура → 1 | Smoke: `plan_accepted` → 2 (A9/B5/B9), `awaiting_spec` → 2 (C3); `flow=stack` без runtime → `TeamError invalid_input`, с `maxCost` → `cost_not_ready`, CLI-путь `TeamError` → exit 1 (`cli.ts:2275-2279`, тест `cli-team.test.ts:293-327` прошёл, exit 1) | pass |
| Не остаётся пара `board=blocked + card=running` | Smoke B3: board `blocked`, card `blocked`; recovery-ветка `blockRunningCard` (`team.ts:631-661`) закрывает `running` до `board.block`; C7 нормализует `running` при `phase=implementing` (тест `:3066`). В executed-сценариях пара не возникла | pass |
| Принятый план не перепланируется | A11, B7/B8: повторные прогоны не вызывают planner/reviewer, hash card неизменен; тесты `:3257`, `:3372` | pass |

## Регрессии и границы

- `flow=session` не сломан: `team.test.ts:2719` (session-карточка рядом с
  включённым card-stack: одна executor-сессия, `review`, `stackRun` нет) прошёл
  в targeted-прогоне; полный suite 972/972.
- Phase-1 `spec-ready`/read-only/ready parity покрыты общим набором, регрессий
  нет (972 pass).
- C10–C12 не начаты: в `PLAN.md` у C10/C11/C12 нет строки `Status: [x]`;
  `--board` не печатает `stack=` (C10), `src/v2/README.md` и
  `SYSTEM_INVARIANTS.md` не изменены (C11).
- Дифф в границах 2a: `git status` — 15 путей (9 modified в `src/v2` и
  `src/__tests__/v2`, 6 untracked — `SPEC.md`, `PLAN.md`, `card-checkpoint.ts`,
  `card-stack.ts` и их тесты). Нет изменений вне scope, нет `console.log`/
  `TODO`/`FIXME` в `team.ts`, `card-stack.ts`, `card-checkpoint.ts`.
- `costKnown=false` ставится в базовом результате stack-пути (`team.ts:679`) и
  в recovery (`team.ts:1534`), т.е. для любого вызова card-stack, а не только
  при пустом ledger.

## Наблюдения (не блокируют C9/2a)

1. **Early-skip после claim.** «Early-skip» для `phase=implementing` не
   выполняется «до claim», как описано в PLAN C8 §1.4 п. 2: `runStackTask`
   делает claim/worktree/start, затем `runCardStack` возвращает terminal
   `plan_accepted`. Функционально acceptance C9 соблюдён (сессий 0, card не
   перезаписан, план не перепланирован), но `board_tasks.attempt` растёт
   (в smoke B наблюдалось 1 → 2). SPEC §11.3/§6.3 этого не запрещают; если
   «до claim» — жёсткое требование, это отдельный follow-up по C8, а не дефект
   C9.
2. **Recovery-only run и `summary.costKnown`.** Прогон, который выполняет
   только recovery уже заблокированной stack-карточки и не вызывает
   card-stack, пишет `team.json` с `cost=0`, `costKnown=true` (записей о
   расходах этого прогона нет; трата принадлежит прошлому run). Это не
   нарушает C9, где `costKnown=false` требуется для прогонов, дошедших до
   card-stack, но cross-run агрегат — предмет 2c.

## Что не проверено и почему

- **Live/paid stack-прогон** не запускался: запрещён условиями задачи и
  выключен в live-CLI до 2c (`--board-flow stack|stack_strict → invalid_input`,
  проверено тестом). Live smoke — 2c.
- **CLI exit 1 для `cost_not_ready`** не прогнан end-to-end через CLI: проверен
  `TeamError`-код `cost_not_ready` и общий маппинг `TeamError → exit 1`;
  отдельного CLI-теста на этот код нет. Exit 1 для stack-disabled CLI выполнен
  (`cli-team.test.ts:293-327`).
- **Точное число записей `card.json`** не инструментировано. Отсутствие второй
  записи установлено чтением кода (ветка `plan_accepted` без `writeCard`),
  неизменностью hash и одним block-событием; счётчика записей в коде нет.
- **2b/2c** (implementing, внутренний gate, внешний merge, reconciliation,
  `appliedUsageKeys`) не проверялись: вне scope 2a и не реализованы.
- **Многопроцессная конкуренция** сверх существующих CAS-тестов
  `card-checkpoint` не воспроизводилась; полный suite включает unit-CAS.
