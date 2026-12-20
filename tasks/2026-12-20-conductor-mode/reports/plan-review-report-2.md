# Plan review 2: conductor-режим deus V2

> Task: 2026-12-20-conductor-mode (SPEC: ARCH-2, active — confirmed; PLAN: 17 карточек K1–K17)
> Reviewer: второе независимое ревью. Отчёт не записан ревьюером (write-инструмента не было в его сессии) и сохранён оркестратором из ответа дословно.

VERDICT: fail
ARCHITECTURE: needs-work

## Сводка

- 0 [Critical], 2 [Major] (новые), 12 [Minor] (новые). M2 и M3 исправлены действительно; M1 и M4 исправлены не полностью.
- SPEC, non-goals, тул-поверхность (8 тулов, нет `accept`/`steer`) и покрытие A1–A13 не нарушены; у всех 17 карточек есть «Как проверить?».

## Статус M1–M4

| # | Статус | Где | Комментарий |
|---|---|---|---|
| M1 | **not-fixed полностью** (new-issue N1) | PLAN.md:92-98, :96, :167, :173-174, :500-505, :276 | Мьютекс `withConductLock` (:94), guard в `send` (:96, K7 :528) и `result` (:96, K9 :626-630), таблица переходов (:163-178) добавлены. Но guard блокирует только `running`/`gating`, а `spawn` персистит intent `starting` и создаёт сессию вне замка (Architecture :95; K6 :501-505). Второй `spawn` видит `starting`, а не `running` → проходит. Обещанный тест «параллельные spawn → один change-ребёнок» (:276) при такой модели не гарантируется. |
| M2 | **fixed** | PLAN.md:214-235, K15 :781-819 | Финализация определена: closing gate до apply, `applyRun`, ветка/merge pending → exit 2 + merge-команда, финальный gate после merge с baseline, матрица исходов, `conductExitCode`. Остаточные мелочи — N7/N8. |
| M3 | **fixed** | PLAN.md:212, K13 :576-613, K9 :629, K15 :594 | `contractHashes`, hash-guard перед accept/done/apply/final gate, deny-overlay дирижёра и детей, тесты на внешнюю подмену и пере-базирование после `--answer`. Остаток — N3. |
| M4 | **fixed для исходного окна**, new-issue N4 | K6 :501-506, K14 :751-779 | Intent (`starting`, boardTaskId) персистится до `claim/start`; orphan-карточки реконсилируются в K14. Не обработан `starting`-ребёнок без `sessionID` (N4). |

## Статус 15 Minor первого ревью

1. fixed (с оговоркой N12). 2. fixed. 3. fixed. 4. fixed в guard, без теста. 5. fixed. 6. fixed. 7. fixed. 8. fixed. 9. fixed. 10. fixed. 11. fixed. 12. fixed (с оговоркой N11). 13. fixed. 14. fixed. 15. fixed.

## Новые находки

### [Major] N1. Guard «один change-ребёнок» не видит `starting`: параллельные spawn/send/result проходят

**Где:** PLAN.md:96, :167, :173-174, :500-505, :94-95, :276.

**Проблема:** `spawn` под замком создаёт карточку и персистит `starting`, затем отпускает замок на `claim/start`, `createRunnerSession` и первый `followUp`. Guard в `spawn`/`send`/`result` читает только `running`/`gating`. Второй параллельный `spawn` видит первого в `starting`, не блокируется и создаёт второго change-ребёнка. То же для `send` и `result`-gate.

**Почему важно:** тот же инвариант «один писатель на дерево» (SPEC §6). Два change-ребёнка пишут в один worktree, gate-evidence снимается с движущегося дерева.

**Что исправить:** guard блокирует любого не-терминального change-ребёнка, включая `starting` (или замок держится до записи `running`/`failed` с обоснованием). Тесты на параллельные `spawn`, `send` во время `starting`, `result` во время `starting`.

### [Major] N2. Стоимость ходов детей негде взять: `waitForSessionTurn` не возвращает cost/tokens, A8 не покрывается

**Где:** PLAN.md:555-562, :721-724, :738. Код: `followUp` при `wait:false` возвращает `queued` без cost (sessions.ts:409-417); cost считается только в `finish()` при ожидании (sessions.ts:296-325).

**Проблема:** `spawn`/`send` ставят промпт через `followUp(wait:false)` → cost хода ребёнка не возвращается. `waitForSessionTurn` по плану возвращает только `status`, хвост ответа и число permission. K12 требует записать cost/tokens каждого платного хода, но источника для детей нет.

**Почему важно:** A8 и «стоимость fail-closed» (SPEC §6) держатся на том, что весь платный расход попадает в `RunState.cost`/`costKnown`. Иначе `--max-cost` видит только дирижёра и не останавливает прогон.

**Что исправить:** `waitForSessionTurn` возвращает delta cost/tokens (как `finish()`), `wait` пишет `StepExecution` с `stepId = child.id`. Альтернатива: `session.get()` до/после и delta в K12. Тест: cost ребёнка в `RunState.cost`, unknown остаётся unknown.

### [Minor] N3. `CONTRACT_DENY_RULES` типизированы как overlay-правила, но кладутся в `PermissionPolicy`

**Где:** PLAN.md:586. Код: `PermissionRule` = `{action, resource, effect}` (types.ts:9-13); `PermissionPolicy.rules` = `{match: RegExp, decision, reason}` (permissions.ts:3-12).

**Что исправить:** два артефакта: overlay `PermissionRule[]` и `CONTRACT_DENY_MATCHERS` для policy (последними, last match wins). Hash-guard остаётся настоящей защитой.

### [Minor] N4. K14 не реконсилирует `starting`-ребёнка без `sessionID`

**Где:** PLAN.md:501-504, :759.

**Проблема:** crash между чекпоинтом intent и `session.create` оставляет `starting` без сессии навсегда.

**Что исправить:** ветка `starting` без `sessionID` → block карточки + child `failed` (или идемпотентно создать сессию), тест.

### [Minor] N5. `gating`-ребёнок после рестарта зависает навсегда

**Где:** PLAN.md:626, :754-758, :177.

**Что исправить:** на resume `gating` → `idle` (gate идемпотентен по fingerprint) или повторный gate; тест.

### [Minor] N6. Завершение долгой операции не проверяет, что статус не отменён: гонка `cancel` vs gate/send/wait

**Где:** PLAN.md:177-178, :529-531, :628-631, :561.

**Что исправить:** применять результат только если статус не изменился (проверка под замком или epoch/generation), тест `cancel` во время gate.

### [Minor] N7. K15 exit 0: «дети терминальны» не гарантировано, success-ветка не закрывает team

**Где:** PLAN.md:191, :194, :200, :797.

**Что исправить:** требовать терминальности всех детей до `done` либо явно отменять/принимать idle-детей в K15; если team намеренно остаётся active — записать это и убрать ложное «дети терминальны».

### [Minor] N8. K15 не объявляет зависимость от K13

**Где:** PLAN.md:594, :806-807.

**Что исправить:** добавить K13 в зависимости K15.

### [Minor] N9. Покрытие A6 и A12 не ссылается на K16

**Где:** PLAN.md:889, :895; K16 :831-845.

**Что исправить:** добавить K16 в строки A6 и A12 (или обосновать, почему unit достаточно).

### [Minor] N10. `maxAttempts` для closing gate не определён

**Где:** PLAN.md:195-196, :268.

**Что исправить:** объявить `CONDUCT_MAX_CLOSE_ATTEMPTS` в бюджете и тест на исчерпание.

### [Minor] N11. «Активные дети» не определены

**Где:** PLAN.md:268, :471.

**Что исправить:** явно: active = статусы не из `done/failed/cancelled/lost`, тест.

### [Minor] N12. K14 использует `outcome` с несуществующими метками и без учёта busy

**Где:** PLAN.md:754-758. Код: `SessionInfo.outcome?: "succeeded" | "failed" | "interrupted"` (types.d.ts:3271), `time.busy`/`time.idle` (:3272-3279).

**Что исправить:** маппинг `succeeded → idle`, `failed/interrupted → failed`; busy по `time`/сообщениям; тест на idle после рестарта.

### [Minor] N13. Два параллельных `wait` по одному ребёнку отвечают на permission дважды

**Где:** PLAN.md:555-561.

**Что исправить:** сериализовать `wait` по child или хранить `handled` в состоянии ребёнка.

### [Minor] N14. Closing gate приписан K2, но в K2 не описан и не тестируется

**Где:** PLAN.md:792 vs K2 :372-389.

**Что исправить:** явный подпункт K2 (вызов `runGate` + `applyBaseline` + переходы closing→active/done) и тест.

## Архитектура и развитие (чеклист канона)

ARCHITECTURE: needs-work

- [x] Fit/reuse.
- [x] Локальность и seam.
- [ ] Контракт, состояние, инварианты — fail: N1, N2, N4, N5, N6.
- [ ] Тестируемость через интерфейс — partial: нет тестов параллельных spawn (N1), суммы cost детей (N2), cancel-during-gate (N6), resume из `starting`/`gating` (N4, N5).
- [x] Точка расширения / альтернативы / revisit.
- [x] Бюджет, проверки, mechanical (N10/N11 уточнить).
- [x] Docs/ADR delta.

## Допущения плана и условия их нарушения

1. MCP-сервер не вызывает handler'ы параллельно (сейчас ГИПОТЕЗА, PLAN.md:17).
2. `waitForSessionTurn` отдаёт стоимость хода ребёнка (в плане нет → N2).
3. `session.get().outcome` отражает текущий ход, а не предыдущий (не доказано → N12).
4. Worktree мержится через `applyRun`, карточка закрывается только при exit 0 (N7).

## Контрверсия по N1

**Альтернатива:** MCP-сервер последователен, `spawn` держит мьютекс до `running`, guard по `running`/`gating` достаточен.

**Почему не снимает:** (а) последовательность вызовов не гарантирована (`mcp.d.ts`), и сам план делает из этого вывод «сериализация обязательна»; (б) Architecture :95 запрещает держать мьютекс на длинных операциях, а создание сессии и первый промпт — сетевые; если `spawn` всё-таки держит замок, это противоречит правилу и блокирует остальных; (в) тест `Promise.all` при guard'е по `running` зависит от планировщика, а не от дизайна. Guard должен включать `starting` или замок честно покрывать переход до `running`.

## Что исправить до кода (Top-3)

1. N1: guard → любой не-терминальный change-ребёнок (`starting` включительно) + тесты.
2. N2: специфицировать сбор cost/tokens ходов детей и тест A8.
3. N4/N5/N6: resume-ветки для `starting` без сессии и `gating`, проверка актуальности статуса при завершении долгих операций, тесты.
