VERDICT: pass

# Plan review r3 — board phase 2c: cost + live evidence

> Дата: 2026-12-08
> Объект: `PLAN.md`, rework 2 (§0.0), карточки C1–C10.
> Вход: `.context/plan-review-report-phase2c-r2.md` (0 Critical, 3 Major, 2 Minor).
> Метод: статическое ревью по тексту плана; код читался точечно для проверки
> реальных сигнатур (`resolveStepModel`, `resolveImplementerModel`,
> `cardDirFor`, `DEFAULT_MODEL_PROFILE`, поля config). Тесты/typecheck/live не
> запускались.

## Итог

**0 [Critical], 0 [Major], 0 [Minor].** Все пять находок r2 закрыты в тексте
плана, регрессии Rework 1 не сломаны. Вердикт — pass.

Все карточки — `Type: exploratory` (PLAN, строки 25–27); механических карточек,
которые мог бы взять `implementer-local`, нет.

## Таблица находок r2

| ID | Статус | Причина |
|---|---|---|
| Major 1 (Q5-модели) | closed | C6 §«Единый резолвер модели» (1010–1023) вводит один `modelFor` на базе `resolveStepModel`; C8 (1331–1346) строит `stackModelFor` с реальной сигнатурой `StepModelOptions`: `step`, `explicitModel`, `stepModels`, `profile`, `registry`, `fallback` (`model.ts:84–118`, проверено). Тот же резолвер обязателен для preflight, `SessionExecutor.modelFor`, `cardStack.modelFor` и ledger. Тесты: `preflights a role model from the profile or stepModels`, `fails before claim when a role model has unknown price`, `records the executor model in the ledger` (1102–1109). |
| Major 2 (session parity) | closed | C8 (1317–1323) вводит общий `selectedStackTasks(board, teamId, taskIds)`; runtime и active-stack guard считаются только по выбранному набору, невыбранная stack-карточка не требует ролей/registry. Тесты `runs a session-only selection without stack roles` и `fails before claim for a selected stack card without roles` (1383–1389) покрывают ровно mixed-команду и выбранную stack без ролей. |
| Major 3 (false-known) | closed | Формула зафиксирована одинаково в §1.4 п.2/8 (242–249, 281–289), C4 (788–794, 812–816) и C7 (1180–1184): `summary.costKnown = recomputedCardKnown && persistedAgentUsageKnown && leadCostKnown && unresolvedPending == 0`. Session-unknown живёт в persisted `agentUsage` и не «лечится» card-пересчётом; тесты `keeps a session-task unknown separate from card knownness` (C4) и `keeps the run unknown after a session-task unknown across resume` (C7, 1244–1247) есть. |
| Minor 4 (scope applied-ключей) | closed | §1.4 п.1 (229–234) и C4 (795–799): `taskId` разбирается из applied-ключа, `card.json` читается через `cardDirFor(projectDir, stackRun, taskId)` даже для невыбранных задач; missing/mismatch complete — `invalid_checkpoint`; импорт/cap — только выбранные. `cardDirFor` существует (`card-checkpoint.ts:217`). Тесты `validates applied keys of unselected tasks`, `rejects a missing complete for an applied key` (857–861) есть. |
| Minor 5 (fail-open hook) | closed | §1.4 п.4 (257–266) и C7 (1191–1197): при `maxCost !== undefined` отсутствие `beforeSession` — `invalid_input` до reserve/claim/первого `executor.run`; без `maxCost` hook остаётся optional. Тест `fails before the first executor.run when --max-cost has no beforeSession hook` (1248–1250) проверяет счётчик `executor.run` = 0 и отсутствие pending. |

## Регрессии Rework 1

Проверено по тексту: K1 (`beforeSession` на восьми call-site, тест aggregate
cap), K2 ($0.5 — порог остановки), M1 (prior ровно один раз), M2 (pending не
мутирует `agentUsage`), M4 (guard снимается только C7; в C6 остаётся
регрессионный тест `keeps cost_not_ready as the guard before C7`), M5 (run-level
импорт всех выбранных stack-задач до первой сессии), M6/M7 (двухфазный
`deus.json`, CLI из корня deus с `--cwd`, preflight), m1–m4 (fail-closed
`persistRun`, pre-session hook, заглушка C9, фактический HEAD/diff в C10) —
не сломаны. Scope, non-goals, бюджет, две live-карточки и 2c-reader не
изменены (PLAN, строки 4–9; §0.2). Новых CLI-флагов/команд/exit-кодов нет.

## Новые находки

Нет Critical/Major/Minor. Отдельно проверены типовые места отказа Rework 2:

- C8 передаёт **тот же** `stackModelFor` в `SessionExecutor`, `cardStack.modelFor`
  и preflight; inline-цепочка `step.model ?? agents.find(...) ?? options.model`
  удаляется, §10.1 добавляет grep-инвариант на отсутствие
  `agentModels[roleAgent]` и наличие `resolveStepModel`/`modelFor`.
- `DEFAULT_MODEL_PROFILE` (`model.ts:14`) и поля `config.modelProfile`/
  `config.stepModels` (`config.ts:19–21`) реальны; `resolveStepModel` принимает
  именно те поля, которые перечислены в C8.
- Mixed-run: `selectedStackTasks` — один helper для CLI и `runCodingTeam`;
  runtime не строится при нулевом выбранном stack-наборе, поэтому session-only
  выборка не зависит от невыбранной stack-карточки.
- Knownness: `persistedAgentUsageKnown` — отдельная non-card часть; empty
  `agentUsage` даёт true, genuine/transient unknown — false; формула AND, а не
  перезапись.

## Допущения, на которых держится pass

1. C6 реализует `modelFor` буквально как `resolveStepModel` с порядком
   `explicitModel → stepModels → step.model → profile → registry → fallback`;
   preflight, executor и ledger получают один и тот же экземпляр, а не три
   одинаковые копии.
2. Effective implementer по-прежнему резолвится существующим
   `resolveImplementerModel`; C6 префлайтит и его, и роль implementer через
   `modelFor`, поэтому неизвестная цена любой из моделей останавливает claim.
3. `selectedStackTasks` фильтрует именно `flow=stack|stack_strict` и
   `done`/`cancelled`; `runCodingTeam` использует тот же helper для active-stack
   guard, а не отдельную выборку по всей команде.
4. `applyCardLedger` применяет complete-ключи до расчёта `spent` в
   `beforeSession`, а `persistedAgentUsageKnown` читает persisted `agentUsage`,
   не пересоздавая его из card-ledger.
5. Валидация applied-ключей действительно читает `card.json` невыбранных задач
   по `taskId` из ключа; импорт/cap при этом не расширяет денежный агрегат.

Нарушение любого пункта — условие повторного ревью; в текущем тексте PLAN эти
пункты закреплены явно.

## Что проверено и что нет

**Проверено статически:** пять находок r2 и их тесты; §0.0 Rework 2; C4, C6, C7,
C8, C10 §10.1/§10.4/§10.5; §3 A1–A13; §1.4 п.1/2/4/8. По коду точечно:
`resolveStepModel` (`model.ts:84–118`), `resolveImplementerModel`
(`stack-card.ts:317–346`), `cardDirFor` (`card-checkpoint.ts:217`),
`DEFAULT_MODEL_PROFILE`, `config.modelProfile`/`stepModels`.

**Не проверено:** тесты, typecheck, live/paid smoke, фактические цены и стоимость
сессий не запускались. Вывод о закрытии находок — по формулировкам плана и
наличию названных тестов, а не по их выполнению.

## Итог по запуску

**C1 можно запускать.** Блокеров нет: 0 Critical, 0 Major. Условие pass —
исполнять карточки в порядке C1 → … → C10 и не ослаблять перечисленные
wiring-инварианты (единый `modelFor`, `selectedStackTasks`, формула knownness,
scope applied-ключей, обязательный `beforeSession` при `maxCost`).
