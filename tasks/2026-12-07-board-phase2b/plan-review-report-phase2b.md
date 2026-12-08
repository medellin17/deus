VERDICT: fail

# Независимое ревью `PLAN.md` этапа 2b

> Baseline: HEAD `ded3253`, `SPEC.md` active, `PLAN.md` 13 карточек, `Status: draft`.
> Ревью статическое: тесты/typecheck не запускались, код не менялся.
> Находки: **0 Critical / 7 Major / 10 Minor**. Вердикт `fail` — есть блокирующие Major.

## 1. Findings

### [Major] M1. C2/C3/§11.7: `updateCard` не может дать `bothWin=0`, как требует probe

**Где:** C2 «Что?» (`updateCard`), C3 «Что?/Как?», SPEC §11.7, §15.2.1, §15.4.

**Проблема.** C2 определяет `updateCard(projectDir, stackRun, taskId, mutate)`: под lock читается snapshot, вызывается `mutate`, запись идёт с `expectFileHash: snapshot.fileHash`. У `updateCard` нет параметра «ожидаемый hash от вызывающего». C3 при этом говорит, что worker принимает «ожидаемый hash» и вызывает `updateCard`; передать этот hash некуда.

Если два процесса стартуют с одинаковым snapshot и оба вызывают `updateCard`, второй ждёт lock, затем **перечитывает уже обновлённый** `card.json`, мутирует его и успешно пишет. Оба обновления применяются последовательно: `bothWin=2`, `oneWin=0`, второй не получает `CardConflictError`. Это не lost update, но это не тот probe, который требует §11.7 («применяется ровно одно обновление; второй получает conflict/retry»). C2-тест «stale CAS → conflict» через `updateCard` тоже невыполним: stale snapshot внутри `updateCard` не используется.

**Почему ломает SPEC.** §11.7 — обязательный пункт 2b; C3 не сможет быть зелёным без изменения контракта. §15.2.1 требует lock до snapshot, идущего в `expectFileHash`; §11.7 требует conflict второго. Совместить это можно, только если вызывающий передаёт свой pre-lock hash, а `updateCard` после lock читает текущий snapshot, сравнивает с ожиданием и при расхождении бросает `CardConflictError`; CAS пишется по текущему snapshot.

**Исправление.**
- Добавить в `updateCard`/`withCardLock` optional `expectedFileHash` (snapshot, прочитанный вызывающим до lock).
- Под lock: re-read → если `expectedFileHash` задан и не совпал → `CardConflictError`; иначе `mutate` и запись с hash текущего snapshot.
- В C3 worker передаёт pre-lock hash; тест проверяет, что итоговое значение содержит ровно одну мутацию, а не сумму двух.
- Явно записать в C2, что CAS остаётся на текущем snapshot, а caller expectation — отдельная проверка после lock.

---

### [Major] M2. C5: `impossible` у implementer-блока трактуется не как в stack

**Где:** C5 «Что?» п. 3; SPEC §3.5.2, §11.4 `(2b)`; `src/v2/stack.ts:2099-2118`.

**Проблема.** План: «`spec`/`impossible` → `blocked`; `plan`/`needs-exploration` → один `cardPlanRework`». В stack `defect === "spec"` уходит в `blocked`, а `impossible` (как и `plan`/`needs-exploration`) попадает в ветку `cardPlanRework`; только при исчерпании `cardPlanRework` — `blocked`. Это разные контракты.

**Почему ломает SPEC.** §3.5.2 и §11.4 `(2b)` требуют «те же gate/verdict/closing-контракты, что в stack». План меняет поведение для одного из четырёх defect-значений. Это не стилистика: от этого зависит, будет ли карточка перепланирована или сразу заблокирована.

**Исправление.** Привести C5 к stack: `spec` → `blocked`; `plan`/`needs-exploration`/`impossible` → один `cardPlanRework`, второй предел → `blocked`. Если отклонение намеренное — это изменение SPEC §3.5.2, а не «та же логика».

---

### [Major] M3. C5: Q5-маршрутизация и availability preflight не могут быть выполнены в заявленном наборе файлов и до claim

**Где:** C5 «Files/Что?», `src/v2/card-stack.ts:44-50` (`CardStackTask`), `src/v2/team.ts:668-814` (claim → worktree → start → attach → `runCardStack`), `src/v2/team.ts:313-316` (`planTeamTasks` пропускает stack-карточки).

**Проблема.**
- C5 требует: `assignee`/`model` карточки влияют только на implementer; неизвестный агент/модель — ошибка **до claim/сессии**, board/worktree не мутируются.
- Но `CardStackTask` содержит только `id/flow/attempt/title/goal`; assignee/model карточки туда не передаются.
- `runStackTask` делает claim, создаёт worktree, делает start/attach и только потом вызывает `runCardStack`. Любая проверка внутри `card-stack.ts` уже после claim и уже мутирует board/worktree.
- `planTeamTasks` явно пропускает `flow !== "session"`, поэтому стековые роли и effective implementer-модель там не валидируются.
- В `Files` C5 нет `team.ts`, хотя именно там находится точка «до claim».

**Почему ломает SPEC.** §3.5.3, §11.4 `(2b)` и §9.4 требуют preflight до claim/сессии и отсутствие мутаций board/worktree при неизвестном агенте/модели. План эту точку не адресует.

**Исправление.**
- Добавить `src/v2/team.ts` в C5.
- Расширить `CardStackTask`/`CardStackOptions` полями `assignee?`, `model?` и передавать их из `runStackTask`.
- Выполнять availability preflight стека и effective implementer-модели в `runStackTask` **до** `board.claim` (или в `planTeamTasks` для stack-карточек), а не в `runCardStack`.
- Тест: неизвестный агент/модель → ошибка до claim, board/worktree не изменились, стоимость не появилась. Cost-preflight остаётся 2c.

---

### [Major] M4. C8/C10/§3.5.10: worktree lifecycle неполон — `finally` удаляет worktree на blocked/interrupted, а branch/base не сохраняются

**Где:** C8, C10 «Что?», SPEC §3.5.5, §3.5.10, §8.2, §13; `src/v2/team.ts:917-923`.

**Проблема.**
1. `runStackTask` в `finally` удаляет worktree при `!keepWorktrees` для **любого** результата. C10 говорит: «`runStackTask` при `card.status=succeeded` вызывает финализатор вместо удаления worktree в `finally`». Для `blocked`/`failed`/`interrupted`/`review` finally по-прежнему удаляет worktree. Тогда:
   - C8 не может продолжить с `currentCard` — worktree уже нет;
   - §3.5.10 «worktree и branch сохраняются до завершения внешнего merge» нарушен;
   - merge-провал не сохраняет работу как evidence.
2. Даже если worktree сохранить, финализатору нужны `branch`, `baseCommit`, `baseBranch` и, возможно, `attachAgentCommit`. `prepareWorkdir` их возвращает, но `runStackTask` их выбрасывает; в `card.json` есть только `worktree`. На cross-run retry после merge-провала `mergeBranch` не сможет получить те же гарантии, что session-путь.

**Почему ломает SPEC.** §3.5.5/§11.3 `(2b)` требуют resume с `currentCard` при живом worktree; §3.5.10 — сохранение worktree/branch до внешнего merge; S7.3 — retry внешней попытки. При текущем C10 оба пути недостижимы в штатном (не `keepWorktrees`) прогоне.

**Исправление.**
- Убрать/условить `finally`-удаление для stack-пути: удалять только после `accept` или при `keepWorktrees`; на `blocked`/`failed`/`interrupted`/`cancelled`/merge-провале — сохранять.
- Сохранять (optional-поля `card.json`, 2b это разрешает) либо детерминированно выводить `worktreeBranch`, `worktreeBaseCommit`, `worktreeBaseBranch`; использовать их в финализаторе.
- Тесты: blocked-run оставляет worktree; resume берёт `currentCard`; merge-провал оставляет worktree/branch; accept удаляет.

---

### [Major] M5. C11: удаление `plan_accepted` ломает auto-approval → planning (не только staging)

**Где:** C11 «Что?», `src/v2/card-stack.ts:499-503`, `:952-955`, `src/v2/team.ts:878-906`.

**Проблема.** `plan_accepted` используется не только как staging-маркер:
- `finalizeDiscover` при auto-approval возвращает `result("plan_accepted", approved.card)` с `phase=planning`;
- `dispatch` специально проверяет `discovered.status === "plan_accepted" && phase === "planning"` и продолжает цикл;
- `team.ts` обрабатывает `plan_accepted` как staging.

C11 требует «удалить `CardStackResultStatus` `plan_accepted` и все switch-ветки/сообщения». Если удалить status/ветки буквально, путь `flow=stack` + `questions=[]` (S2/§11.2 2a) перестаёт доходить до planning: `runDiscover` не сможет вернуть continuation, `dispatch`/team потеряют переход. C11 — `mechanical`, и в ней нет шага «заменить не-staging использование».

**Почему ломает SPEC.** Регрессия S2 и §11.2 «auto-approval в том же прогоне; planning-сессия стартует в том же прогоне». Это уже принятое поведение 2a, 2b не должен его ломать.

**Исправление.** До C11 явно изменить `finalizeDiscover`/`dispatch`: возвращать `{advance: ...}` или сразу продолжать planning, не используя `plan_accepted`; либо оставить `plan_accepted` для auto-approval и удалить только staging-ветки/сообщения. C11 должна перечислять оба использования и иметь тест «auto-approval доходит до implementing в том же прогоне».

---

### [Major] M6. C9: «tombstone не перезаписывает `succeeded`» противоречит SPEC для cancel в `review`

**Где:** C9 «Что?», SPEC §5 S7.5, §6.3 (`review → cancel → cancelled; card: cancelled`), §3.5.6; `src/v2/cli.ts:1654-1692`.

**Проблема.** C9: «Tombstone не перезаписывает `succeeded`/уже `cancelled`». Но в `review` карточка штатно имеет `card.status=succeeded` (внутренний stack закрыт). SPEC S7.5: «`cancel` на любом статусе: доска `cancelled`, `card.json status=cancelled`; `stack_run` остаётся для аудита». §6.3 для `review → cancel` прямо пишет «card: cancelled». C9 оставит `card.status=succeeded` при board `cancelled` — это нарушает S7.5/§6.3 и матрицу §6.2.

**Почему ломает SPEC.** Это не сохранение evidence, а другой статус карточки. Если нужно сохранить evidence успеха — его можно продублировать в артефакт/событие, но `card.status` по SPEC должен стать `cancelled`.

**Исправление.** В `review` cancel писать `status=cancelled` (сохраняя `stack_run` и evidence в артефактах/событии). Тест: review cancel → board cancelled, card cancelled, `stack_run` сохранён, resume запрещён. Если продукт хочет оставлять `succeeded` как evidence — это изменение SPEC S7.5, а не молчаливое исключение.

---

### [Major] M7. C10: `no-changes → submit(skipped)` и «done по правилам session» конфликтуют с DoD «done только при verification passed»

**Где:** C10 «Что?», SPEC §3.5.7, §3.6, §11.4 `(2b)`.

**Проблема.** C10 одновременно пишет:
- «`done` только после post-merge gate `passed`»;
- «`no-changes` → `submit(skipped)` как session-путь»;
- «no-changes → `submit(skipped)`, `done` по правилам session».

Для stack-карточки с пустым diff это оставляет неопределённость: может ли `review` с `verification.status=skipped` дойти до `done`? SPEC §3.5.7/§3.6/§11.4 `(2b)` требуют `done` только при `verification.status=passed` и post-merge gate. Если `board.accept` принимает skipped, C10 ослабляет инвариант; если не принимает — карточка навсегда остаётся в `review`, и план должен это явно сказать.

**Почему ломает SPEC.** DoD 2b и §11.4 `(2b)` — не «как session», а конкретный инвариант `passed`. Для stack-пути `no-changes` — отдельное решение, которого в SPEC нет.

**Исправление.** Явно описать stack-путь `no-changes`: `review` с `verification=skipped` и без `accept` (или `blocked`), либо считать это `passed` только при наличии внутреннего gate/verifier evidence; добавить тест «no-changes не приводит к done». Если нужен session-parity, это изменение SPEC.

---

### [Minor] m1. C9: cancel в `claimed` при `stack_run=NULL` не может писать tombstone

**Где:** C9, SPEC §8.1 (claim → worktree → start → attach), §6.4; `src/v2/team.ts:747-755`.

**Проблема.** C9 разрешает `claimed` cancel и требует tombstone через lock/CAS. Но у первой stack-карточки в `claimed` `stack_run` ещё NULL, `card.json` отсутствует; путь карточки требует `stackRun`. Создать его нельзя: `flow=stack` + `stack_run=NULL` + `card.json` — запрещённое состояние §6.4; attach возможен только после start.

**Исправление.** Разделить: `claimed` + `stack_run` set + card существует → tombstone; `claimed` + `stack_run=NULL`/нет card → только board cancel, без tombstone (checkpoint ещё не создан). Тест на оба случая. Если SPEC требует tombstone всегда — это SPEC-DEFECT §3.5.6/§6.4.

---

### [Minor] m2. C1: «нечитаемый owner пережидает grace ≥60 c» несовместимо с ожиданием 5 c

**Где:** C1 «Что?», SPEC §15.2.4/§11.7; `src/v2/lock.ts:45, 207-209`.

**Проблема.** `withCardLock` ограничивает ожидание 5 c, а unreadable owner по SPEC должен пережидать grace ≥60 c. Если понимать «пережидает» как «вызывающий ждёт 60 c», это противоречит 5 c. Если как «lock старше grace можно забрать», тест должен старить файл, а не спать.

**Исправление.** Зафиксировать: owner моложе grace → `CardCheckpointError`/busy; старше grace → takeover; в тестах использовать `utimes`/управляемое время. Явно сказать, что ожидание 5 c относится к live/readable owner.

---

### [Minor] m3. C1: sync-модуль и 5-секундный poll не имеют механизма ожидания

**Где:** C1 «Что?»; `card-checkpoint.ts` полностью синхронный.

**Проблема.** `withCardLock` с poll 50 ms и лимитом 5 c в синхронном коде требует busy-loop или `Atomics.wait`; иначе придётся делать API async и менять все вызовы (`team`, `cli`, `card-stack`). План этого не выбирает.

**Исправление.** Явно выбрать: sync + `Atomics.wait` (или эквивалент) либо async `withCardLock`/`updateCard` с перечнем затронутых call-site. Добавить тест, что ожидание не блокирует event loop навсегда.

---

### [Minor] m4. C5/C6: forward-reference на hash guard создаёт содержательный цикл

**Где:** C5 «Что?» п. 1 («hash guard (C6) перед сессией»), карта зависимостей C6 → C5.

**Проблема.** C5 не может вызывать helper C6, потому что C6 зависит от C5. Либо C5 реализует свой guard, либо C6 добавляет все точки после C5; сейчас C5 DoD требует полноценный цикл с guard, которого ещё нет.

**Исправление.** Убрать `(C6)` из C5; в C5 сессии без новых guard-точек, в C6 — все четыре точки и тесты. Либо сделать C6 prerequisite и переставить порядок.

---

### [Minor] m5. C6: `assertCardDocumentsUnchanged` проверяет PLAN.md, но не `plan.json`

**Где:** C6 «Что?»; `src/v2/card-stack.ts:288-318` (`readPlanPair`).

**Проблема.** `card.plan.hash` — hash markdown. Если `plan.json` изменён, а `PLAN.md` совпадает, implementer получает другой план, чем принят. 2a уже проверяет пару через `readPlanPair`. C6 говорит только «читает SPEC.md и PLAN.md».

**Исправление.** Helper должен читать пару `PLAN.md` + `plan.json`, проверять `renderStackPlanMarkdown(plan) === markdown` и hash; тест на подмену `plan.json`.

---

### [Minor] m6. C8: изменение `Board.retry` для stack — поведенческое изменение вне §3.5

**Где:** C8 «Что?»; SPEC §2.1 (описание факта), §8.2; `src/v2/board.ts:1032-1055`.

**Проблема.** Код `retry` всегда делает `attempt = attempt + 1`; SPEC §2.1 утверждает, что stack-retry сохраняет attempt, но это описание, а не acceptance-пункт. C8 меняет поведение Board для stack. Это нужно для «attempt совпадает» в resume, но добавляет regression-риск и не входит в §3.5 буквально.

**Исправление.** Либо подтвердить это как отдельное решение/SPEC-исправление с тестами (session retry +1; stack retry +0; reclaim/rework +1), либо не менять retry и строить reuse на worktree path, а не на attempt. Сейчас план называет это «восстановлением инварианта», но SPEC §2.1 — таблица фактов, а не требование.

---

### [Minor] m7. C2: возможен nested lock `approveSpec` внутри `updateCard`

**Где:** C2 «Что?» (approveSpec под lock, updateCard под lock).

**Проблема.** Если `approveSpec` реализуется через `updateCard`, а сам `updateCard` уже держит lock, повторный `withCardLock` того же pid увидит «живой» owner и будет ждать 5 c/ошибку. Аналогично для plan-артефактов.

**Исправление.** Зафиксировать: `withCardLock` не реентерабелен; `approveSpec` — одна секция `withCardLock` (SPEC → hash → card), не вызывается внутри `updateCard`; добавить тест на отсутствие двойного захвата.

---

### [Minor] m8. C9: cancel во время сессии должен пережить post-session `appendUsage`

**Где:** C9 «Что?»; `src/v2/card-stack.ts:443-463` (`appendSessionUsage`), C2 `updateCard`.

**Проблема.** CLI пишет tombstone `cancelled`, пока сессия ещё идёт. После сессии runner добавляет usage. Если это делать из старого snapshot, можно либо получить CAS-conflict, либо (при неаккуратном update) вернуть `running`. C9 говорит «runner увидит cancelled на следующем boundary», но не фиксирует, что usage-запись сохраняет cancelled.

**Исправление.** `appendSessionUsage` — через `updateCard`: re-read, append usage к текущему card, не менять `status=cancelled`; тест «cancel во время сессии → card cancelled, usage добавлен, новых сессий/merge нет».

---

### [Minor] m9. C13: e2e «cancel во время сессии» требует управляемого fake executor

**Где:** C13 «Что?», `src/__tests__/v2/team.test.ts`.

**Проблема.** Чтобы отменить карточку именно во время сессии, fake executor должен уметь «зависнуть» до сигнала, а тест — выполнить cancel в этот момент. В C13 это не описано; иначе тест выродится в cancel до сессии.

**Исправление.** Указать hook/`deferred` в fake executor, порядок «start session → cancel → release → assert no merge»; иначе §11.3 cancel-тест неполон.

---

### [Minor] m10. Type: `mechanical` у C2/C11 скрывает дизайн-решения

**Где:** C2, C11.

**Проблема.** C2 вводит новый API `updateCard`/`withCardLock` и меняет сигнатуры `approveSpec`; C11 удаляет status, используемый не только staging. Обе помечены `mechanical`, хотя содержат выбор контракта. Для локальной модели это риск «застрянет/сделает буквально».

**Исправление.** Либо перевести C2/C11 в `exploratory`, либо дать точный образец/таблицу замен (особенно C11 — все использования `plan_accepted`). Известные файлы у обеих есть, поэтому это не Major по правилу «mechanical без файлов».

---

## 2. Чеклист покрытия SPEC

### §3.5 — границы 2b

| Пункт | Карточки | Статус |
|---|---|---|
| 3.5.1 Implementing, один worktree | C5 | ⚠️ M2/M3 |
| 3.5.2 Те же gate/verdict/closing-контракты | C5 | ⚠️ M2 |
| 3.5.3 Q5-роли, preflight до claim | C5 | ⚠️ M3 |
| 3.5.4 Hash guard | C6 | ⚠️ m5 |
| 3.5.5 Resume `currentCard`/карточка 1 | C8 | ⚠️ M4 |
| 3.5.6 Safe-boundary cancel | C9 | ⚠️ M6/m1/m8 |
| 3.5.7 Внешний commit/merge/submit/accept | C10 | ⚠️ M7 |
| 3.5.8 Изоляция провала | C10/C13 | ✅ (при M4) |
| 3.5.9 Замена staging-останова | C7/C11 | ⚠️ M5 |
| 3.5.10 Lifecycle worktree | C8/C10 | ⚠️ M4 |
| 3.5.11 Сериализация `card.json` | C1–C3 | ⚠️ M1/m2/m3/m7 |
| 3.5.12 Docs delta | C12 | ✅ |

### §11 `(2b)`, включая §11.7

| Пункт | Карточки | Статус |
|---|---|---|
| §11.3 resume оба пути | C8 | ⚠️ M4 |
| §11.3 cancel в running | C9 | ⚠️ M6/m1/m8 |
| §11.4 hash guard implement/verifier/closing/commit/merge | C6 | ⚠️ m5 |
| §11.4 последовательные карточки, один worktree, dirty один раз | C5 | ✅ (при M4) |
| §11.4 implementer/verifier/closing контракты; `cardRework`/`cardPlanRework`/`gateAttempt`/`cardEscalated` | C5 | ⚠️ M2 |
| §11.4 Q5: assignee/model только implementer; preflight до claim | C5 | ⚠️ M3 |
| §11.4 внешний merge/submit/accept; done только passed | C10 | ⚠️ M7 |
| §11.4 две stack-карточки, изоляция | C10/C13 | ✅ |
| §11.6 cancel help/README | C9/C12 | ⚠️ M6 |
| §11.7 lock+CAS, probe, stale/grace, 2a-совместимость | C1–C3 | ⚠️ M1/m2/m3/m7 |

### §15 — предусловие сериализации

| Требование | Карточки | Статус |
|---|---|---|
| Lock на весь RMW, до snapshot | C1/C2 | ✅ структурно; M1 |
| Один writer `card-checkpoint` | C2 | ⚠️ m7 |
| CAS обязателен после lock | C2 | ⚠️ M1 |
| Stale lock, pid, grace, fail-closed | C1/C3 | ⚠️ m2 |
| Ограниченное ожидание | C1 | ⚠️ m3 |
| Cleanup, lock не в worktree/board | C1 | ✅ |
| Совместимость `version=1`, 2a-фикстура | C4 | ✅ |
| Не блокировать cancel/spec-ready проектным lock | C1 | ✅ |

### Сценарии

| Сценарий | Карточки | Статус |
|---|---|---|
| S5 same-run resume | C8/C13 | ⚠️ M4 |
| S6 cross-run resume | C8 | ⚠️ M4 |
| S7 возврат на доску: merge/post-gate/accept/retry | C10 | ⚠️ M7/M4 |
| S7.4 внутренний blocked не мержит | C5/C10 | ✅ (при M4) |
| S7.5 cancel на любом статусе | C9 | ⚠️ M6/m1 |

### Состояния и переходы

| Проверка | Карточки | Статус |
|---|---|---|
| §1.2/§6.2 матрица board × card × stack_run | C7/C8/C9/C10 | ⚠️ M6 |
| §6.3 `review → cancel → card cancelled` | C9 | ⚠️ M6 |
| §6.4 запрещённые состояния | C8/C9 | ⚠️ m1 |
| `succeeded` только `closing` | C4 | ✅ |
| `stack_run`/`flow` не меняются в обход reset/detach | C8 | ✅ |
| Нет `spec_hash` на доске | C8/C9 | ✅ |

### Hash guard, external merge, cancel, resume, docs, verify

| Блок | Карточки | Статус |
|---|---|---|
| Hash guard во всех четырёх новых точках | C6 | ⚠️ m5 |
| External merge после внутреннего closing | C10 | ✅ по порядку; M7 |
| Cancel: claimed/running/review | C9 | ⚠️ M6/m1/m8 |
| Resume: currentCard и карточка 1 | C8 | ⚠️ M4 |
| Docs: README/C16/help без 2c | C12 | ✅ |
| Финальный verify: typecheck/test/diff/e2e fake | C13 | ✅ по составу; зависит от Majors |

---

## 3. Проверка порядка и зависимостей

| Условие | Результат |
|---|---|
| Lock раньше RMW | ✅ C1 → C2 → C3 стоят первыми; но контракт M1 делает C3 невыполнимым |
| Staging removal после implementing | ✅ C7 после C5 |
| Retirement staging после замены | ✅ C11 после C7/C10; ⚠️ M5 — замена неполная (auto-approval) |
| Внешний merge после внутреннего closing | ✅ C10 после C5/C7 |
| Нет циклов в таблице зависимостей | ✅ таблица ациклична |
| Нет содержательных циклов | ⚠️ C5 ссылается на C6 при зависимости C6 → C5 (m4) |
| Worktree lifecycle | ❌ M4: finally удаляет на blocked; branch/base не durable |

Карточки идут строго последовательно, параллельного запуска нет. Это правильно для 2b.

---

## 4. Проверка реализуемости

| Точка интеграции | Факт | Вывод |
|---|---|---|
| `lock.ts` | `tryCreate` (hard-link), `steal` (rename), `isAlive`, grace 60 c уже есть | ✅ extraction возможен; m2/m3 |
| `card-checkpoint.ts` | `readCard`/`writeCard`/`initCard`/`approveSpec`/`appendUsage`/`KNOWN_KEYS` есть; `writeCardFile` делает CAS | ✅ `updateCard` реализуем; M1, m7 |
| `card-stack.ts` | `dispatch`, `persist`, `appendSessionUsage`, `runPlanning`, `runPlanReview`; `plan_accepted` используется для auto-approval | ⚠️ M5; helpers есть |
| `stack.ts` | `buildStackImplementPrompt`, `buildStackVerifierPrompt`, `buildStackClosePrompt`, `parseImplementerBlock` (в `block.ts`), `runGate`/`applyBaseline` | ✅ переиспользование реально; полного rewrite не требуется |
| `team.ts` | `runStackTask`, `prepareWorkdir`, `removeWorkdir`, `blockRunningCard`, `recoverStackTasks`, `gateAtHead`, `mergeLock`, `commitWorktree`/`mergeBranch` | ⚠️ M3/M4; финализатор выносим |
| `worktree.ts` | `prepareWorkdir` падает на существующем каталоге; возвращает `baseCommit`/`baseBranch` | ✅ C8 reuse реализуем; M4 — сохранить branch/base |
| `cli.ts` | `cancelCardWithCas`, `prepareStackSpecReady`, stack-cancel запрет | ✅ путь есть; M6/m1 |
| Тесты | `card-stack.test.ts`, `team.test.ts`, `cli-board.test.ts`, fake executor | ✅ паттерны есть; M1/m9 |

План **не** обещает переписать `stack.ts` целиком: C5 говорит «только импорты выделенных helper'ов», helper-функции действительно существуют. Это выполнимо.

Worktree lifecycle — главный разрыв: создание/повторное использование описано, но очистка на неуспешных путях и durability branch/base не доведены.

---

## 5. Проверяемость

У каждой карточки есть исполнимая проверка:

- C1/C2/C3/C4/C5/C6/C7/C8/C9/C10/C11 — `node --import tsx --test ...` + `npm run typecheck`;
- C12 — grep по README/C16/help;
- C13 — `npm run typecheck`, `npm test`, `git diff --check`, `test -f` отчёта, `git status --short`.

E2E на fake executor без live/paid заявлен в C13 и покрывает: полный путь stack, awaiting_spec→spec-ready, resume оба пути, cancel до/во время сессии, hash mismatch, две карточки, session-регрессию, live-CLI отказ, `--max-cost`+stack, `costKnown=false`, отсутствие `appliedUsageKeys`.

Блокирующие для проверяемости:
- M1: C3 probe не может дать `bothWin=0`;
- M4: resume-тест с `currentCard` пройдёт только при `keepWorktrees` или после исправления cleanup;
- M6: тест review-cancel зафиксирует неверный `succeeded`;
- M3: нет теста preflight до claim;
- m9: нет hook для cancel во время сессии.

---

## 6. Scope

| Проверка | Результат |
|---|---|
| Нет cost reconciliation / `appliedUsageKeys` / exactly-once | ✅ C13 явно проверяет отсутствие; §0 non-goal |
| Нет per-agent budget/cost-preflight ролей | ✅ оставлено 2c |
| Нет live `flow=stack\|stack_strict` | ✅ C13 проверяет `invalid_input` |
| Нет live smoke/live evidence | ✅ C13 только fake |
| Нет auto-accept/auto-merge/per-card merge/параллельных карточек | ✅ §0/§1.10 |
| Gate/merge/accept не ослаблены | ⚠️ M2 (verdict), M6 (cancel), M7 (no-changes) |
| `flow=session` не меняется | ✅ заявлено; m6 требует регрессии retry |
| Docs не обещают 2c | ✅ C12 |

Отдельно: C8 меняет `Board.retry` для stack (attempt сохраняется) — это поведенческое изменение доски, не перечисленное в §3.5. Оно обосновано SPEC §2.1, но §2.1 — таблица фактов, а не acceptance. Нужно либо подтвердить, либо убрать (m6).

---

## 7. SPEC-DEFECT

Подтверждённого SPEC-DEFECT, который блокирует 2b, нет.

- M1 решается в рамках SPEC: optional `expectedFileHash` + re-read под lock + CAS по текущему snapshot. Это не противоречит §15.2.1, если «snapshot, который пойдёт в `expectFileHash`» — текущий snapshot после lock, а caller expectation проверяется отдельно.
- M6 — не SPEC-DEFECT, а противоречие плана SPEC: план должен писать `cancelled` в review.
- M7 — если команда решит, что `no-changes`/`skipped` может давать `done`, это будет изменение SPEC §3.5.7/§3.6/§11.4, а не текущий контракт.
- m1 — если SPEC требует tombstone даже при `stack_run=NULL`, это SPEC-DEFECT §3.5.6/§6.4; в текущей формулировке достаточно board-only cancel.

---

## 8. Что не проверено

- Не запускались `npm test`, `npm run typecheck`, `git diff --check`, cross-process probe.
- Не читались целиком `stack.ts` (2550 строк), `team.ts` (2389), `cli.ts` (2838), все тесты; проверялись точки интеграции и упомянутые функции.
- Не проверялся точный контракт `Board.accept` (принимает ли `verification=skipped`) — от этого зависит серьёзность M7.
- Не проверялись `roles.ts`/`loadAgents`/registry на предмет availability preflight и маршрутизации моделей — M3 сформулирован по файлам и порядку вызовов.
- Не проверялись возможности fake executor для «зависшей» сессии (m9).
- Не перечитывался полностью архив 2a (`SPEC.md`, `PLAN.md`, verify-отчёты); использованы ссылки SPEC и текущий код.
- Не проверялись live/paid сценарии — вне scope 2b.
- Файл `.context/plan-review-report-phase2b.md` не записан: лимит шагов исчерпан до `write`; отчёт возвращён в ответе.

---

## 9. Итог

**VERDICT: fail**

- **0 Critical / 7 Major / 10 Minor.**
- **Блокирующие:** M1 (updateCard/probe §11.7), M2 (`impossible` vs stack), M3 (Q5 preflight до claim), M4 (worktree lifecycle/branch-base), M5 (C11 ломает auto-approval), M6 (review-cancel vs SPEC), M7 (no-changes/done).
- **До кода исправить:** контракт `updateCard` с caller hash; выравнять implementer-defect-контракт со stack; добавить `team.ts` и preflight в C5; убрать `finally`-удаление worktree для stack и сохранить branch/base; заменить не-staging использование `plan_accepted`; привести review-cancel к `card cancelled`; явно решить `no-changes`.
- **После этого:** перепрогнать ревью, затем C1 и далее.

---

## Re-review (2026-12-08)

VERDICT: fail

Rework 1 проверен по тексту `PLAN.md` (1350 строк), а не по таблице rework. Все семь прежних Major и десять Minor закрыты по существу; новые findings ниже. Pass невозможен: остаётся новый `[Major]` N1.

### Таблица закрытия findings

| Finding | Статус | Evidence |
|---|---|---|
| **M1** `updateCard` без caller hash | **closed** | C1: `withCardLock` принимает `expectedFileHash`, под lock re-read и сравнение, `CardConflictError` (строки 311–331); C2: `updateCard` проверяет pre-lock hash, CAS по текущему snapshot (393–402); C3: worker получает pre-lock hash, `bothWin=0`, `oneWin=1`, ровно одна мутация (484–508); тесты stale caller hash (452–455, 523–528) |
| **M2** `impossible` ≠ stack | **closed** | C5 п.3: `spec` → `blocked`; `plan`/`needs-exploration`/`impossible` → один `cardPlanRework`, затем `blocked` (621–625); тест (695–696) |
| **M3** Q5/preflight не в Files и не до claim | **closed** | C5 Files содержит `src/v2/team.ts` (597); `CardStackTask/Options.assignee/model` (642–643); preflight в `runStackTask` **до `board.claim`** (644–650); тест без мутаций board/worktree/card (696–698, 675) |
| **M4** worktree lifecycle/branch-base | **closed** | C4 durable `worktreeBranch/worktreeBaseCommit/worktreeBaseBranch` (550–553); C8 не удаляет stack-worktree на blocked/failed/interrupted/cancelled/merge-fail, cleanup только accept/keepWorktrees (856–874, 900–901); C10 использует durable поля (1038–1049); тесты lifecycle (925–926, 1079–1081) |
| **M5** C11 ломал auto-approval | **closed** | C7 переводит auto-approval `finalizeDiscover` на `PhaseOutcome`/`advance` и `dispatch` продолжает цикл (788–794); C11 — точная таблица всех `plan_accepted` (1105–1113); тест `questions=[]` → implementing в том же прогоне (829–832, 1148–1150) |
| **M6** review-cancel оставлял `succeeded` | **partially** | C9 текст: review-cancel переводит `succeeded` в `cancelled`, evidence дублируется в событие/артефакт (956–958); тест проверяет board/card/stack_run (1000–1001), но **не проверяет** evidence — см. N3 |
| **M7** no-changes мог дать done | **closed** | C10: stack `no-changes` → board `blocked`, card `succeeded`, `submit`/`accept` не вызываются, `done` нет (1040–1043); тест (1080–1081) |
| **m1** claimed без stack_run | **closed** | C9: без `stack_run`/card — только board cancel; с card — tombstone (951–955); тест оба случая (998–999) |
| **m2** grace 60 c vs 5 c | **closed** | C1: 5 c только живой/читаемый owner; нечитаемый моложе grace → busy, старше → takeover по mtime/`utimes` (320–323, 362–364) |
| **m3** sync poll | **closed** | C1: `Atomics.wait`, poll 25 ms, перечень call-site, без async-API (324–327) |
| **m4** forward-reference C5→C6 | **closed** | C5 п.1: «новые hash-guard точки добавляет C6 (C5 от них не зависит и не вызывает helper C6)» (617–618); C6 зависит от C5 (747) |
| **m5** `plan.json` не проверялся | **closed** | C6 читает пару `PLAN.md`+`plan.json` через `readPlanPair`, `renderStackPlanMarkdown` и hash (721–729); тест подмены `plan.json` (759–762) |
| **m6** Board.retry вне §3.5 | **closed** | C8 D1: stack retry `+0`, session `+1`, reclaim/rework `+1`; тесты (884–889, 921–922) |
| **m7** nested lock approveSpec | **closed** | C2: `approveSpec` — одна секция `withCardLock`, не вызывается внутри `updateCard` (405–410, 431–432); тест double-lock (456–457) |
| **m8** appendUsage возвращал running | **closed** | C2/C5/C9: `appendSessionUsage` через `updateCard`, re-read, status не меняется, `cancelled` сохраняется (414–415, 658–660, 969–971); тест (997–998) |
| **m9** нет fake-hook | **closed** | C13: fake executor с `deferred`-hook, порядок session → cancel → release → assert (1243–1246) |
| **m10** mechanical C2/C11 | **closed** | C2 переведён в `exploratory` (378); C11 остаётся `mechanical` с точной таблицей всех использований `plan_accepted` (1105–1113) |

### Новые findings

#### [Major] N1. C5/C11: лимит `MAX_PHASE_TRANSITIONS = 16` не покрывает план из 8 карточек

**Где:** C5 (616, 670–672), C11 (1111), C13 (1237–1239); код: `src/v2/card-stack.ts:95` (`MAX_PHASE_TRANSITIONS = 16`), `:928` (цикл `dispatch`).

**Проблема.** C5 описывает пофазный dispatch: `implementing → verifying → closing`; для каждой карточки последовательно `currentCard = 0..N-1`. При такой схеме один проход `dispatch` даёт минимум `3` перехода до implementing, затем по `2` перехода на карточку (implementing→verifying→implementing/closing) и ещё один на closing/succeeded. Для 8 карточек это `3 + 2*8 + 1 = 20` переходов, а существующий цикл обрывается на 16 с `phase transition limit exceeded`. План не меняет лимит и не говорит, что `runImplementing` обрабатывает все карточки внутри одной фазы; C5-тесты проверяют только 1 и 2 карточки, C13 e2e не проверяет 8.

**Почему ломает SPEC.** §11.4 `(2a)` и C5 допускают 1–8 карточек плана. На 7–8 карточках stack-карточка уйдёт в `blocked` на техническом лимите, хотя реализация ещё не завершена; DoD 2b («внутренние карточки реализованы») не достигается.

**Исправление.** Либо поднять `MAX_PHASE_TRANSITIONS` до `3 + 2*8 + 8` (запас на rework) и добавить тест восьми карточек; либо явно сделать `runImplementing`/`runVerifying` единым циклом по всем карточкам с одним переходом на фазу. В C5/C13 добавить проверку 8-карточного плана.

#### [Minor] N2. C10: не описано, откуда `runStackTask`/финализатор получает run baseline

**Где:** C10 (1031), `src/v2/team.ts:534–550` (`Deps` без baseline), `:556` (`gateAtHead(deps, baseline)`), `:668` (`runStackTask(task, deps)`), `:926–931` (`runTask(..., baseline)` роутит stack до передачи baseline).

**Проблема.** C10 требует post-merge gate «при том же baseline», но `runStackTask` не получает `baseline` и `Deps` его не содержит. Если финализатор вызовет `gateAtHead(deps, undefined)`, pre-existing failures не будут отделены от новых; «те же гарантии», что session-путь, не выполняются.

**Исправление.** Передавать `baseline` в `runStackTask`/`completeExternalTask` (или добавить в `Deps`) и покрыть тестом с pre-existing failing check.

#### [Minor] N3. C9: тест review-cancel не проверяет сохранение evidence

**Где:** C9 (956–958, 1000–1001).

**Проблема.** Текст требует дублировать evidence успеха в событие/артефакт, но тест проверяет только board/card/stack_run. Требование M6 «evidence сохранён» не доказано.

**Исправление.** В тесте review-cancel проверить наличие события/артефакта с успехом (например, `close-report.md` или событие) после перевода card в `cancelled`.

#### [Minor] N4. C5: «известность effective implementer-модели» не имеет определённого source of truth

**Где:** C5 (644–650).

**Проблема.** C5 требует preflight модели карточки, но не говорит, где хранится список известных моделей. `options.agents` — `AgentRef[]` с `model`; card `model` — произвольная строка. Без явного набора тест «неизвестная модель» нельзя сделать детерминированным, а проверка может случайно отвергнуть валидную модель.

**Исправление.** Зафиксировать `knownModels = модели из options.agents + options.model (+ registry)`, проверять card model по нему; тест с явно неизвестным значением.

### Что не проверено

- Не запускались тесты/typecheck; повторное ревью статическое.
- Не проверялся полный набор тестов `team.test.ts`/`card-stack.test.ts` на совместимость с новыми D1 и lifecycle-сценариями — только текст плана и упомянутые точки кода.
- Не проверялся `Board.accept` на exact-условие `verification=skipped`; M7 закрыт по тексту C10, но поведение board не подтверждено запуском.
- Не проверялся 8-карточный e2e: N1 выведен из `MAX_PHASE_TRANSITIONS` и структуры dispatch, а не из прогона.
- Не проверялись `roles.ts`/`loadAgents`/registry для N4; source of truth моделей остаётся предположением.
- Не проверялись fake executor deferred-hook и фактическая воспроизводимость cancel-теста.
- Не проверялись live/paid сценарии — вне scope 2b.

---

## Final review (2026-12-08)

VERDICT: pass

Rework 2 проверен по тексту `PLAN.md` (1437 строк), не по таблице. N1–N4 закрыты; новых Critical/Major нет. `pass` означает готовность к C1, а не подтверждение запуском: все тесты остаются задачей C5/C9/C10/C13.

### N1–N4

| Finding | Статус | Evidence |
|---|---|---|
| **N1** transition limit для 8 карточек | **closed** | C5 «Transition budget» (622–632): `MAX_PHASE_TRANSITIONS` 16 → 128; `phaseTransitionBudget(cardCount) = min(128, max(16, 8*cardCount + 8))`. Арифметика: 8 карточек → `8*8+8 = 72`; база без rework — `3` перехода до implementing + `2*8` фаз + `1` closing = `20`, запас 52; даже при `cardRework` и `cardPlanRework` на каждой карточке (8 переходов на карточку) получается 68 < 72. Floor 16 до принятого плана, бюджет — после `plan_review pass` из `plan.json.cards.length` (626–629). C5-тесты: 8 карточек до `succeeded`, бюджет 16/72, искусственный always-advance с инъектированным бюджетом 3 (722–726); C13 e2e 8 карточек и cap-тест (1292–1294). C11 не удаляет cap (1164–1167). Обхода нет: бюджет ограничен сверху 128, снизу 16, всегда передаётся в `dispatch` |
| **N2** post-merge baseline | **closed** | C10 (1071–1076): `runTask(task, deps, baseline)` уже имеет `baselineBox`; `runStackTask` получает baseline третьим аргументом и передаёт в `completeExternalTask`; `gateAtHead(deps, baseline)`, не `undefined`; `Deps` не получает второго baseline. Тест pre-existing failing check vs новый failing check (1125–1127) |
| **N3** review-cancel evidence | **closed** | C9 (1037–1044): до cancel фиксируется `close-report.md`; после tombstone — board/card `cancelled`, `stack_run` сохранён, `close-report.md` существует и байт-идентичен; DoD обновлён |
| **N4** source of truth моделей | **closed** | C5 (662–671): knownModels = `options.agents[].model` + `options.model`; card.model — только override; effective implementer-модель резолвится через существующий `resolveTaskModel` (`team.ts:248`) и проверяется `assertModelRef` (`model.ts:37`); при заданном `options.agents` модель обязана быть в knownModels; тест `provider/unknown-model` (731–733) |

### Регрессии прежних findings

Проверено по тексту C1–C13 и design brief:

- **M1–M5, M7 — остаются closed.** Rework 2 не менял C1/C2/C3, C5 defect-маршрут, C5 preflight, C4/C8 worktree, C7 auto-approval, C10 no-changes. Новые вставки N1/N4 не ослабляют прежние условия.
- **M6 — полностью closed.** C9 теперь проверяет `close-report.md` как evidence (1037–1044), закрывая прежний тестовый пробел.
- **m1–m10 — остаются closed.** C9, C1, C5, C6, C8, C13 не потеряли соответствующие условия; C11 сохраняет cap и таблицу `plan_accepted`.
- **Scope 2c.** C13 по-прежнему требует отсутствия `appliedUsageKeys`/reconciliation, `costKnown=false`, `--max-cost` + stack отказ, live flow off. Cost-кода в C5/C10 нет.
- **Gate/merge/accept.** C10 сохраняет `done` только при `verification.status=passed` и post-merge gate; no-changes → `blocked`; accept только passed. C9 review-cancel не ослабляет accept, а фиксирует отмену с evidence.
- **Структура.** 13 карточек, 13 `Type`, `Status: draft`; проверки/DoD на месте; новых карточек/зависимостей нет.

### Новые findings

Нет новых `[Critical]`/`[Major]`. Остаются только проверяемые тестами допущения, не findings:
- запас 72 для 8 карточек проверяется тестом C5/C13, а не аналитически в этом ревью;
- gate-retry внутри фазы не должен расходовать phase transition; это следствие «пофазного» dispatch, тест 8 карточек должен это подтвердить;
- `applyBaseline` для pre-existing failure проверяется тестом C10;
- `resolveTaskModel`/knownModels проверяется тестом N4.

### Что не проверено

- Тесты, `npm run typecheck`, `npm test`, `git diff --check` не запускались; ревью статическое.
- 8-карточный fake-прогон и always-advance cap-тест не выполнялись.
- Тест baseline (pre-existing vs new failing check) не выполнялся; поведение `applyBaseline` принято по коду.
- Тест `close-report.md` byte-identical не выполнялся.
- `resolveTaskModel`/`loadAgents`/registry и `provider/unknown-model` не проверялись запуском.
- `Board.accept` для `verification=skipped` не проверялся; M7 закрыт по тексту C10.
- Fake deferred-hook и live/paid сценарии не проверялись.

---

## Targeted review C6 (2026-12-08)

VERDICT: pass

C6 после `BLOCKED: plan-defect` действительно сужен до существующих точек; merge-guard не потерян, а перенесён в C10. Новых `[Critical]`/`[Major]` нет. Остаётся один `[Minor]` по тестовому сценарию C10 (T1).

### C6 — выполнимость

| Проверка | Результат | Evidence |
|---|---|---|
| C6 не требует `commitWorktree`/`mergeBranch` | **closed** | C6, строки 762–766: внешний путь появляется только в C10; строки 790–792: «C6 **не** требует и не тестирует `commitWorktree`/`mergeBranch`»; строки 825–829: DoD не содержит merge-точек |
| Реально существующие точки | **closed** | C6, строки 781–787: implementer/verifier/closing + `team.ts` вход в `case "succeeded"` до внешнего финализатора; код: `card-stack.ts:206` (`guardCardDocuments`), `:414` (`assertCardDocumentsUnchanged`), guard-вызовы `:1300`, `:1362`, `:1550`, `:1582`, `:1955`, `:2008`; `team.ts:1050–1063` (`case "succeeded"` → `assertCardDocumentsUnchanged`) |
| Helper экспортирован для C10 | **closed** | C6, строки 798–799; код `card-stack.ts:414` — `export function assertCardDocumentsUnchanged`; C10, строки 1093–1095 использует его |
| C6 DoD/тесты выполнимы | **closed** | C6, строки 811–829: тесты только на implementer/verifier/closing/`case "succeeded"`, без несуществующего merge; C6 `Files` содержит `card-stack.ts`/`team.ts`; Status C6 отсутствует, `[x]` не стоит |
| Мёртвый код | **closed** | В C6 нет требований к несуществующим вызовам; `guardCardDocuments` реально используется в card-stack, `assertCardDocumentsUnchanged` — в team и будет использован C10; текущий `case "succeeded"` без C10 останавливает карточку, а не создаёт мёртвый merge-путь |

### C10 — merge guard

| Проверка | Результат | Evidence |
|---|---|---|
| C10 явно владеет guard | **closed** | C10, строки 1093–1098: guard непосредственно перед `commitWorktree` и `mergeBranch`; mismatch → card/board `blocked`, commit/merge не запускаются |
| Guard обязателен, не опция | **closed** | C10, строки 1126–1129: «Hash guard — обязательное условие C10»; C10 зависит от C6 (строка 1143) |
| Тест на SPEC/PLAN.md/plan.json | **closed по тексту; T1** | C10, строки 1162–1164: подмена SPEC/PLAN.md/plan.json после `succeeded` → `commitWorktree`/`mergeBranch` не вызваны; DoD 1169–1171 |
| Merge-guard не ослаблен | **closed** | C10 сохраняет `commitWorktree`/`mergeBranch` под `mergeLock`, post-merge gate, `submit`/`accept` только при passed, `done` только после gate; guard добавлен перед ними, а не вместо них. C6 guard входа в `case "succeeded"` остаётся дополнительным, не заменяющим C10 |
| Порядок/зависимость | **closed** | C6 → C7 → … → C10 не изменён; C10 зависит от C6; 13 карточек; scope 2b/2c не расширен |

### Новый finding

#### [Minor] T1. C10-тест «подмена после succeeded» может проверять C6, а не C10 guard

**Где:** C10, строки 1162–1164; C6, строки 785–787; `team.ts:1050–1063`.

**Проблема.** C6 уже вызывает `assertCardDocumentsUnchanged` при входе в `case "succeeded"`. Если C10-тест меняет SPEC/PLAN/plan.json после `succeeded`, но до входа в `case "succeeded"`, сработает C6, а не C10. Тест останется зелёным даже при удалённом guard непосредственно перед `commitWorktree`/`mergeBranch` — то есть не докажет, что merge-guard C10 существует.

**Исправление.** В C10-тесте либо вызывать `completeExternalTask` напрямую (обойдя C6 `case succeeded`), либо добавить тестовый seam/хук между C6-проверкой и `commitWorktree`, чтобы подмена происходила после C6. Проверить, что `commitWorktree`/`mergeBranch` не вызваны именно из-за C10 guard. Это Minor: реализация C10 явно требует guard, но текущий тест не различает два guard'а.

### Регрессии и scope

- **M1–M7, m1–m10:** не затронуты Rework 3; C6/C10 меняют только место merge-guard. M6 evidence-тест C9 остаётся.
- **13 карточек:** C6, C7, C8, C9, C10, C11 на месте; `Status: accepted`; C6 без `[x]`.
- **Gate/merge/accept:** C10 не ослабляет; guard добавляется перед commit/merge; no-changes → blocked; accept только passed.
- **2c:** cost reconciliation/`appliedUsageKeys`/live flow не добавлены; C13 остаётся.

### Что не проверено

- Тесты C6 не запускались; факт «64 card-stack / 116 team / typecheck 0» принят из сообщения implementer, не воспроизведён.
- C6 code-review ограничен чтением `card-stack.ts`/`team.ts`; полный прогон guard-сценариев (SPEC/PLAN/plan.json до сессий и до `case succeeded`) не выполнялся.
- C10 ещё не реализован: проверен только план и перенос guard; фактический `completeExternalTask`/`commitWorktree`/`mergeBranch` не проверялся.
- T1 не проверен запуском; тестовый seam не реализован.
- `Board.accept`/post-merge baseline/8-карточный e2e не запускались.
- Live/paid сценарии — вне scope 2b.

