VERDICT: fail

# Plan review r2 — board phase 2c: cost + live evidence

> Дата: 2026-12-08
> Объект: `PLAN.md`, rework 1 (§0.0), карточки C1–C10.
> Вход: `.context/plan-review-report-phase2c.md`.
> Метод: статическое ревью; тесты и live/paid вызовы не запускались.
> Проверены §0.0, §1.4, §1.8, §1.10, C5–C7, C10, §3; для сверки — C1, C4,
> C8, C9, `SPEC.md` OQ1/§7.6/A10, `config.ts:parseChecks`, наличие `--cwd`.

## Итог

**0 [Critical], 3 [Major], 2 [Minor].** Вердикт — fail.

Rework закрывает K1, K2, M1, M2, M4, M5, M6, M7 и m1–m4, но не закрывает три
Major: два старых замечания (Q5-модели и session-parity) выпали из §0.0, а
исправление M3 (пересчёт `workCostKnown`) теряет unknown от `flow=session`.
Дополнительно два Minor по fail-open `beforeSession?` и по scope валидации
`appliedUsageKeys` при resume подмножества.

## Таблица находок

| ID | Статус | Причина |
|---|---|---|
| K1 | closed | `beforeSession` встроен в `sessionWithUsage` и вызывается на восьми call-site до reserve/`executor.run`; тест C7 `stops the next session when the aggregate cap is reached` есть. Оговорка — Minor 5. |
| K2 | closed | SPEC OQ1/§7.6/A10 переформулированы в «порог остановки»; PLAN §1.8, C10 §10.3/§10.4 и §3 A10 больше не обещают `≤ $0.5`, evidence фиксирует фактическую сумму и per-session cost. |
| M1 | closed | §1.4 п.1–2/8–9 и C5: prior входит один раз (new run — через applied keys, resume — через persisted summary); тесты `prior $0.3/$0.5`, `prior $0.6 stops`, `resume does not double an applied prior` есть. |
| M2 | closed | Pending не мутирует `agentUsage`, ведётся per-agent unresolved set; complete того же ключа снимает маркер, genuine unknown остаётся false; тесты C4/C6 есть. |
| M3 | partial | `recomputeRunKnown` сбрасывает `workCostKnown=true` по applied card-ключам, но `workCost` включает `flow=session`; unknown сессии при resume теряется (Major 3). |
| M4 | closed | Guard'ы `cost_not_ready` остаются в C5/C6 и снимаются только в C7; C5/C6 проверяются helper'ами/seam'ами, цикл недостижимого DoD разорван. |
| M5 | closed | Run-level импорт всех выбранных stack-задач до цикла задач и до первой сессии; тест `session task plus stack prior >= cap calls no executor` есть. |
| M6 | closed | C10 создаёт `deus.json` heredoc'ом в формате object name→command (подтверждено `config.ts:parseChecks`), запускает CLI из корня deus с существующим `--cwd`, preflight `--help`/`--board` есть. |
| M7 | closed | Двухфазный `deus.json` (card 1 — только `readme`, card 2 — `readme`+`notes`); финальная проверка `README.md` и `NOTES.md` на итоговой ветке есть. |
| m1 | closed | `persistRun` fail-closed на card/stack-путях, следующая сессия не открывается; тест C7 `does not open the next session when team.json cannot be written` есть. |
| m2 | closed | `beforeSession` — pre-session hook до reserve и `executor.run`, не только после complete. |
| m3 | closed | C9 ставит заглушку `live evidence: planned (C10)`; C10 обязан заменить её фактической строкой. |
| m4 | closed | C10 §10.4 фиксирует фактический `git rev-parse HEAD`, `git status --porcelain` и sha256 рабочего diff; baseline указан отдельно. |

## Новые находки

### [Major] 1. Q5-модели: preflight, executor и ledger по-прежнему могут смотреть на разные модели

**Где:** C6 (строки 937–942), C8 (1188–1197), §0.0. Это старое M4 прошлого
отчёта, но в rework-таблице его нет.

**Проблема.** C6 preflight берёт модель роли как
`agentModels[roleAgent] ?? options.model`. C8 для executor/ledger определяет
`stackModelFor = step.model ?? agents.find(a => a.id === step.agent)?.model ??
options.model`. Ни один из путей не использует `resolveStepModel`
(`model.ts:94–117` по прошлому отчёту), который в `--pipeline stack` учитывает
`stepModels`/`profile`/registry. Если `step.model` или profile задаёт другую
модель, preflight проверяет одну цену, executor запускает другую модель, а
`card.json.usage` может записать третью. При `--max-cost` неизвестная цена
проходит мимо preflight.

**Почему важно.** Preflight — единственная защита от платной сессии с
неизвестной ценой; Q5 требует «модели ровно как `--pipeline stack`». Текущий
тест C6 покрывает только implementer-override, а не расхождение
profile/stepModels/registry.

**Что исправить.** Один резолвер effective model (существующий
`resolveStepModel` либо `agentModel(registry, roleAgent, fallback)`) для
preflight, `stackModelFor`/executor и ledger. Тест: модель роли из
profile/stepModels отличается от run-model; preflight видит именно её; при
неизвестной цене с cap — ошибка до claim; `card.json.usage[].model` совпадает
с моделью execution и preflight.

### [Major] 2. `flow=session` в смешанной команде по-прежнему зависит от невыбранной stack-карточки

**Где:** C8 (1180–1183, 1202–1203), C7/C10 тесты; старое M6 прошлого отчёта,
в §0.0 не отражено.

**Проблема.** C8 определяет необходимость stack runtime по **всей команде**
(`board.list({teamId})`, исключая `done`/`cancelled`), а не по выбранному
набору `--team-tasks`. Если в команде есть stack-карточка в
`backlog`/`awaiting_spec`, но текущий запуск выбирает только session-карточку,
C8 всё равно строит stack runtime: `resolveStackAgents` требует все пять ролей,
`loadRegistry`/`agentPolicies` могут дать ошибку. `runCodingTeam` по прошлому
отчёту также видит active stack-карточку и требует `cardStack`. В результате
`flow=session` не независим от stack-ролей, вопреки обещанию C8 и regression
parity 2b. Тест C8 `keeps flow=session without cardStack` покрывает только
команду без stack-задач вообще, а не смешанную с невыбранной stack-карточкой.

**Почему важно.** Это ослабление 2b и регрессия для существующих session-команд:
появление любой stack-карточки в backlog ломает session-run.

**Что исправить.** Считать потребность в runtime и active-stack guard по
выбранному набору (`options.taskIds`/`selectReadyTasks`), а не по всей команде.
Тест: команда с session-карточкой и невыбранной stack-карточкой,
`--team-tasks <session-id>`, stack-роли отсутствуют → session-run проходит;
выбранная stack-карточка без ролей → понятная ошибка до claim.

### [Major] 3. M3: пересчёт `workCostKnown` теряет unknown от `flow=session`

**Где:** C4 (744–747, 760–765), §1.4 п.8, C7 (1081–1083).

**Проблема.** `recomputeRunKnown` ставит `workCostKnown = true`, если все
applied-ключи имеют matching complete с `costKnown=true` и нет unresolved
pending. Но `workCost` включает стоимость `flow=session`, которая не имеет
`card.json`-ledger и не представлена в applied-ключах. Если session-задача
вернула `costKnown=false`, на resume helper не видит этого unknown и может
выставить `workCostKnown=true`; `summary.costKnown` станет true, cap продолжит
тратить, evidence будет врать. Это нарушает §7.2 «unknown ≠ 0» и известный
инвариант I6.

**Почему важно.** Это false-known, а не ложный false: он снимает защиту cap и
искажает evidence. Старый M3 лечил липкий false, новый пересчёт создаёт
обратную ошибку.

**Что исправить.** Разделить knownness card- и non-card-трат: например,
`workCostKnown = persistedNonCardKnown && recomputedCardKnown`, либо хранить
unknown-ключи session-трат. Тест: mixed-run, session-задача с
`costKnown=false` + stack-карточка, `--resume` → `summary.costKnown` остаётся
false и cap блокирует новую сессию.

### [Minor] 4. Не задан scope валидации/пересчёта `appliedUsageKeys` при resume подмножества

**Где:** C4 (731), C5 (858), C10 §10.3 (команды 2–3 с
`--team-tasks "$ID2"`).

**Проблема.** `appliedUsageKeys` — run-global, а run-level импорт читает только
выбранные stack-задачи. После card 1 в `team.json` остаются applied-ключи
card 1; resume с `--team-tasks ID2` по букве C4 должен проверить, что каждый
applied-ключ имеет matching complete. Если проверка смотрит только выбранные
карточки, ключи card 1 не найдутся → `invalid_checkpoint`; если ключи
невыбранных карточек пропускаются, инвариант не проверяется. Ключ содержит
`taskId` (`${stackRun}/${taskId}/${index+1}`), поэтому решение возможно, но в
плане оно не зафиксировано и теста нет.

**Что исправить.** Явно: валидация/пересчёт читают card.json всех задач,
упомянутых в applied-ключах (или хранят taskId рядом с ключом), импорт/cap —
только выбранные. Тест: card 1 applied, resume только с card 2 проходит без
повторного применения; искусственно отсутствующая complete-запись card 1 даёт
`invalid_checkpoint`.

### [Minor] 5. `beforeSession?` остаётся optional, хотя guard в C7 снимается

**Где:** C2 (562), C7 (1061–1076).

**Проблема.** C7 удаляет `cost_not_ready`; если `runCardStack` вызван с
`maxCost`, но без `beforeSession`, aggregate-гейта нет. C7 делает обязательным
`onUsageRecorded`, но не `beforeSession`. Живой team-путь hook передаёт, однако
тип допускает fail-open для другого call-site/теста.

**Что исправить.** Требовать `beforeSession`, когда `maxCost !== undefined`
(или всегда на stack-пути), либо сохранять guard при его отсутствии; тест:
`maxCost` без hook → ошибка до любого `executor.run`.

## Что проверено и что нет

**Проверено статически:** SPEC OQ1/§7.6/A10 против PLAN §1.8/C10/§3; K1/K2,
M1–M7, m1–m4; C1/C4/C5/C6/C7/C8/C9/C10; `parseChecks` в
`src/v2/config.ts` (object name→command); наличие `--cwd` в `src/v2/cli.ts`.

**Не проверено:** тесты, typecheck и live/paid smoke не запускались; цены
провайдера и фактическая стоимость сессий не измерялись; выводы о коде — по
чтению и прошлому отчёту, не по запуску. Внешний merge/accept в C10 не
проверялся отдельно: предполагается, что его выполняет существующий
lead/внешний шаг, а не скрипт §10.3.

## Итог по запуску

**C1 запускать нельзя по правилу гейта:** остаются 3 [Major]. Блокируют:
Q5-резолвер моделей (C6/C8), session-parity в смешанной команде (C8) и
false-known от session-трат при resume (C4). После правки этих трёх мест,
закрытия двух Minor и повторного прохода `plan-reviewer` — C1 можно начинать;
сам C1 (ledger pending/complete) от блокеров не зависит.
