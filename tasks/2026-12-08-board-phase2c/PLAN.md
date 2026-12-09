# PLAN: board phase 2c — cost + live evidence

> Task: `2026-12-08-board-phase2c`
> Rework: **2** — закрыты 3 Major и 2 Minor из
> [`.context/plan-review-report-phase2c-r2.md`](.context/plan-review-report-phase2c-r2.md);
> Rework 1 закрыл K1, K2, M1–M7, m1–m4 по
> [`.context/plan-review-report-phase2c.md`](.context/plan-review-report-phase2c.md)
> (см. §0.0). Scope, non-goals, бюджет, две live-карточки, hard gate live и
> 2c-reader не менялись.
> Status: accepted — r3 `pass` (0 Critical/Major/Minor, см.
> [`.context/plan-review-report-phase2c-r3.md`](.context/plan-review-report-phase2c-r3.md));
> build идёт: C1/C2 — `[x] done` (code-verification pass), следующая — C3;
> live/paid не запускались.
> SPEC: [`SPEC.md`](SPEC.md) — `Status: active — confirmed 2026-12-08`
> (OQ1–OQ7 решены; SPEC не переоткрывается)
> Базовая линия: HEAD `352ad5c` (`chore(tasks): archive board phase 2b`), ветка
> `master`; рабочее дерево изменено карточками C1/C2 — modified
> `src/v2/card-stack.ts`, `src/v2/card-checkpoint.ts` и два теста
> (`src/__tests__/v2/card-stack.test.ts`, `src/__tests__/v2/card-checkpoint.test.ts`);
> `SPEC.md` и `PLAN.md` — untracked.
> Дата: 2026-12-08
> Контракт phase 2: [`tasks/2026-12-07-board-phase2b/SPEC.md`](tasks/2026-12-07-board-phase2b/SPEC.md)
> (обязательны §3.2 строка 2c, §3.5 «Не входит в 2b (2c)», §9, §11.1 (2c),
> §11.5, §11.6 (2c), §6.2/§6.3, §13, §14).
> 2b: done 2026-12-08, архив
> [`tasks/2026-12-07-board-phase2b/`](tasks/2026-12-07-board-phase2b/);
> residual risks 2b известны и в 2c не чинятся (см. §0.2).
> Порядок: **C1 → C2 → C3 → C4 → C5 → C6 → C7 → C8 → C9 → C9b → C10**.
> Все карточки исполняются строго последовательно, по одной.
> Параллельный запуск карточек плана не планируется.
> **Все карточки — `Type: exploratory`.** Механических карточек в плане нет:
> даже правки по образцу затрагивают денежное состояние, lock/CAS или live
> wiring, поэтому локальный `implementer-local` не используется.
> **Единственная точка участия пользователя — C10, live smoke:** запуск только
> после явного текстового `ok` в чате; explicit deferral не принимается (OQ5).

## 0.0. Rework 1 — что изменено после ревью

Вход — отчёт ревью
[`.context/plan-review-report-phase2c.md`](.context/plan-review-report-phase2c.md).
Находки K1–K2/M1–M7/m1–m4 в принятой нумерации rework приведены ниже и закрыты
в этом плане. Ни одно замечание не отклонено как неверное.

| # | Находка | Решение | Где закрыто |
|---|---|---|---|
| **K1** | Нет глобального cap между внутренними сессиями | В `CardStackOptions` добавлен типизированный pre-session гейт `beforeSession`, который видит `workCost + leadCost + knownness`; вызывается на **каждой** из восьми сессий через единый seam `sessionWithUsage` до reserve и `executor.run`. После первой сессии cap достигнут → вторая не вызывается; `team.json` фиксирует `costCapped`. | §1.3 I11, §1.4 п.4, C2/C6/C7; тест C7 `stops the next session when the aggregate cap is reached` |
| **K2** | План обещал жёсткий потолок `$0.5` | `$0.5` — **порог остановки**, не потолок. Evidence фиксирует фактическую сумму, стоимость каждой сессии и возможный перелёт одной сессии. Pre-session estimate/provider limit не добавляются. A10 согласован с обновлённым SPEC. | §0.1 п.10, §1.8, C10 §10.3/§10.4, §3 A10 |
| **M1** | Prior мог попасть в cap дважды | Один порядок: reconciliation только неприменённых ключей → `workCost`/`agentUsage` обновлены → `cap = workCost + leadCost`; prior входит ровно один раз (новый run — через applied keys, resume — через persisted summary, не оба). | §1.4 п.1/2/8/9, C5/C7; тесты `prior $0.3 at cap $0.5 allows`, `prior $0.6 at cap $0.5 stops`, `resume does not double an applied prior` |
| **M2** | Sticky unknown у агента | Pending не мутирует `agentUsage`; ведётся per-agent unresolved set из ledger + applied keys. Complete того же ключа снимает маркер; genuine unknown (`costKnown=false`) остаётся навсегда. | §1.3 I12, §1.4 п.1/6, C4/C6; тесты `allows the next session after a pending key completes known`, `keeps a genuine unknown model unknown for the agent` |
| **M3** | Sticky `workCostKnown` на resume | `workCostKnown` пересчитывается из `card.json.usage` + applied keys, а не наследуется слепо из `summary.costKnown`. A2 проверяет `true` после known complete; A5 — genuine unknown остаётся `false`. | C4/C5/C7; тест `resume recomputes costKnown=true after a known complete` |
| **M4** | Цикл C5/C6 ↔ C7 guard | Выбран вариант (a): C5/C6 проверяются unit-тестами чистых функций/seam'ов без снятия guard'а; C7 снимает **оба** guard'а и несёт end-to-end тесты. После любой карточки живой stack не может стартовать paid-сессию без cap/preflight (live CLI выключен до C8). | §1.10, §2, C5/C6/C7 |
| **M5** | Prior импортировался только на текущей stack-задаче | Run-level импорт прошлых ledger **всех** выбранных stack-задач с `stack_run` до первой платной сессии run (до цикла задач), чтобы session-задача не потратила деньги раньше. | §1.4 п.1, C5/C7; тест `session task plus stack prior >= cap calls no executor` |
| **M6** | Live harness не запускался | Создаётся реальный `deus.json` (heredoc, формат object name→command), CLI запускается из корня deus с `--cwd "$SMOKE"` (tsx резолвится из `deus/node_modules`), до платных команд — preflight `--help` и `--board`. | C10 §10.3 |
| **M7** | Check не доказывал deliverable карточки 2 | Двухфазный `deus.json` в scratch-репо: card 1 гейтится только `readme`; после card 1 добавляется `notes`, card 2 гейтится обоими. Финальное evidence проверяет оба файла на итоговой ветке. | C10 §10.3/§10.4 |
| **m1** | Запись `team.json` только warning | `persistRun` возвращает успех; на card/stack-путях ошибка записи — fail-closed (следующая сессия не открывается); warning остаётся только для не-card путей. A2 проверяет, что второй `executor.run` не вызван. | §1.4 п.1/4/6, C4/C7 |
| **m2** | Гейт только после complete | `beforeSession` — pre-session hook: сверка неприменённых ключей и cap-гейт **до** сессии, не только после complete. | §1.4 п.4, C2/C6/C7 |
| **m3** | C9 ссылался на live evidence до C10 | C9 пишет только строку-заглушку `live evidence: planned (C10)`; финальную строку с фактами добавляет C10 после smoke. | C9/C10 |
| **m4** | C10 evidence фиксировал только baseline `352ad5c` | Evidence пишет фактический `git rev-parse HEAD`, `git status --porcelain` и sha256 рабочего diff, а baseline указывается отдельно. | C10 §10.4 |

### Rework 2 — 3 Major и 2 Minor из r2

Вход — отчёт
[`.context/plan-review-report-phase2c-r2.md`](.context/plan-review-report-phase2c-r2.md):
0 Critical, 3 Major, 2 Minor. Ни одно замечание не отклонено; закрыты все пять,
закрытые части Rework 1 не переписаны.

| # | Находка | Решение | Где закрыто | Тест |
|---|---|---|---|---|
| **Major 1** | Preflight, executor и ledger могли взять разные модели: `agentModels[roleAgent] ?? options.model` против `step.model ?? agent.model ?? options.model` | Один резолвер: `resolveStepModel` (profile/stepModels/registry) через `modelFor`, собранный в C8; та же функция передаётся в `SessionExecutor`, `cardStack.modelFor` и C6-preflight. Inline-резолверы ролей удалены; `cardStack.modelFor` обязателен на stack-пути. | C6, C8, §1.4 п.4 | C6 `preflights a role model from the profile or stepModels`; `fails before claim when a role model has unknown price`; `records the executor model in the ledger` |
| **Major 2** | `flow=session` в смешанной команде зависел от невыбранной stack-карточки | Потребность в stack runtime и active-stack guard считаются по выбранному набору (`options.taskIds` / `selectReadyTasks`), а не по всей команде; общий helper `selectedStackTasks` для CLI и team. | C8, §1.4 п.1 | C8 `runs a session-only selection without stack roles`; `fails before claim for a selected stack card without roles` |
| **Major 3** | Пересчёт `workCostKnown` терял unknown от `flow=session`: `summary.costKnown` мог стать `true` | Knownness разделён: card-часть пересчитывается из ledger (`recomputedCardKnown`), non-card knownness берётся из persisted `agentUsage` (AND, не сброс); `summary.costKnown = recomputedCardKnown && persistedAgentUsageKnown && leadCostKnown && unresolvedPending == 0`. | §1.4 п.2/8, C4, C7 | C4 `keeps a session-task unknown separate from card knownness`; C7 `keeps the run unknown after a session-task unknown across resume` |
| **Minor 4** | Не задан scope валидации `appliedUsageKeys` при resume подмножества | Валидация/пересчёт читают `card.json` **всех** задач, упомянутых в applied-ключах (taskId разбирается из ключа); импорт/cap — только выбранные. | §1.4 п.1/8, C4 | C4 `validates applied keys of unselected tasks`; `rejects a missing complete for an applied key` |
| **Minor 5** | `beforeSession?` остаётся optional при снятом guard | При `maxCost !== undefined` hook обязателен: ошибка до reserve/любого `executor.run` в `runCardStack` (и до claim в team-пути); без `maxCost` — no-op/optional. | §1.4 п.4, C2, C7 | C7 `fails before the first executor.run when --max-cost has no beforeSession hook` |

## 0. Scope 2c

### 0.1. Что покрывает план

План покрывает ровно SPEC §4 (S1–S8), §7 (контракты), §8 (инварианты) и §11
(A1–A13):

1. pending/complete ledger в `card.json`: pending валиден без `sessionId`,
   complete обязателен с `sessionId`, единственный переход `pending → complete`,
   резерв до платной сессии, ключ не переиспользуется (S1, A1);
2. reserve/complete на всех восьми call-site ролей `card-stack` (S1, A1);
3. стоимость stack-результата: только новая известная стоимость этой попытки,
   unknown не выдаётся за `$0` (S3, §7.3, A1/A5);
4. reconciliation `card.json ↔ team.json`: optional `appliedUsageKeys`,
   exactly-once, атомарная запись delta + `agentUsage` + ключа (S2, S5, A2/A3/A7);
5. подъём прошлого ledger в новый run до первой сессии и cap по агрегату
   «прошлый ledger + текущий run + lead» (S3, A4/A5);
6. per-agent budget mini-stack, cost-preflight всех ролей и эффективной модели
   implementer до claim/сессии (S4, A6);
7. удаление заглушек `cost_not_ready` и безусловного `costKnown=false` (S6,
   §7.5, A5/A8);
8. включение live-CLI `flow=stack|stack_strict` и передача stack runtime в
   `--team-run` только после зелёных A1–A7 (S6, A8);
9. docs delta: `SYSTEM_INVARIANTS.md` C16, `src/v2/README.md`, CLI help (S7, A9);
10. live smoke двух карточек в общем бюджете **$0.5 — порог остановки** (не
    жёсткий потолок) на scratch-репозитории в `/tmp/opencode` и финальный гейт
    2c (S7, A10–A13).

### 0.2. Явно не входит в 2c

Не реализуется, не обещается и не считается «попутным улучшением»:

- conductor, миссии, mission contract, Steward, drift-лог;
- визуальный UI/холст, mermaid-редактор, Electron;
- V1 DAG (`src/dag/`), `DAGEngine` и DAG-фичи вне доски;
- параллельные внутренние карточки mini-stack, неограниченный fan-out,
  per-card branch/merge, auto-accept, auto-merge, ослабление gate;
- шаг 4 из `DESIGN-BOARD-IDEAS.md` (финальный gate после N merge);
- изменение `deus.json`, `.opencode/**`, V1, дизайн-документов, архивов 2a/2b;
- новые колонки/индексы `board.db`; схема остаётся v7, `Board` — единственный
  writer статусов;
- второй writer `card.json`/`team.json`; `spec_hash`/`phase`/`cost` на доске;
  перенос `SPEC.md`/`PLAN.md` в корень проекта или worktree;
- новые CLI-команды, флаги и exit-коды; runtime kill switch live flow;
- учёт стоимости переходов доски, `--board`, `--board-graph`, `spec-ready`,
  approval, gate/checks, commit/merge/apply, заметок и событий;
- live/paid прогон без явного бюджета и подтверждения;
- изменение `spec-ready` для `flow=session` (P7 phase 1) и семантики
  `awaiting_spec` доски;
- починка residual 2b: `tookOverStale` attribution, deferred-Promise cancel,
  mismatch `stackFinalIdentity`. Это известные ограничения, отдельных карточек
  для них нет.
- **Amd 2026-12-09, узкое исключение:** сквозной
  `awaiting_spec`→`spec-ready`→`resume` — не residual, а обязательный путь A10
  (SPEC §5, §8.3 п.8). Разрешён только фикс bookkeeping-`assignee`
  claim-holder (C9b); семантика `awaiting_spec`/`spec-ready`, `flow=session`,
  gate/merge/accept и прочие residual не меняются.

`flow=session` — regression parity: те же prompt/gate/merge/accept, без
`stack_run`/`card.json`; `--board`/`--board-graph` — read-only и без изменений
формата.

## 1. Design brief

### 1.1. Cost-модель и состояния ledger

Стоимость трёхзначна и никогда не сводится к ложному нулю:

| Состояние записи | `cost` | `costKnown` | Что значит для агрегата |
|---|---|---|---|
| `pending` | отсутствует | `false` | сессии ещё нет/она не завершилась; денежной delta нет, unknown учитывается для cap/budget |
| `complete_known` | finite `>= 0` | `true` | известное число, включая **known zero** free-модели |
| `complete_unknown` | отсутствует | `false` | сессия была, цена неизвестна; денежной delta нет, агрегат unknown |
| `applied` | как у complete | как у complete | ключ уже в `team.json`; повторно не применяется |

Состояние ledger-записи и её отражения в team:

```text
States: none | pending | complete_known | complete_unknown | applied
Events: reserve | session_known | session_unknown | crash | reconcile | resume

| State            | Event           | Next              | Effect                                   | Guard                    |
|------------------|-----------------|-------------------|------------------------------------------|--------------------------|
| none             | reserve         | pending           | append pending, positional key           | before paid session      |
| pending          | session_known   | complete_known    | sessionId + cost, state=complete         | session finished         |
| pending          | session_unknown | complete_unknown  | sessionId, costKnown=false               | session finished         |
| pending          | crash           | pending           | no cost, no applied key                  | process dies             |
| complete_known   | reconcile       | applied           | delta + key atomically                   | key not applied          |
| complete_unknown | reconcile       | applied           | unknown + key atomically                 | key not applied          |
| applied          | resume          | applied           | skip                                     | key present              |
| pending          | reconcile       | pending           | unknown, no applied key; cap blocks      | no complete              |
```

Pending **не** мутирует `agentUsage`: иначе `addAgentUsage` навсегда оставил бы
`costKnown=false` даже после known complete (M2). Unresolved pending ведётся
отдельным per-agent set и снимается, когда тот же ключ становится complete.

Запрещённые состояния (проверяются валидацией и тестами):

- pending с `cost`; complete без `sessionId`; `costKnown=false` с `cost`;
  `costKnown=true` без finite `cost`;
- pending-ключ в `appliedUsageKeys`;
- complete-ключ, применённый дважды; delta без ключа или ключ без delta;
- `costKnown=true` при unresolved pending в наблюдаемом ledger;
- `flow=session` с `card.json`/`stack_run`; второй writer `card.json`/`team.json`.

`CardStackResult.cost` — **только новая** известная стоимость сессий этой
попытки/вызова; прошлый ledger в result не дублируется. Прошлый ledger
поднимается в `summary`/`agentUsage` отдельным reconciliation-контуром.
`summary.cost` — общий известный агрегат (прошлый + текущий + lead).

### 1.2. Один writer и границы

| Состояние | Writer | Readers |
|---|---|---|
| `card.json.usage` (pending/complete) | `card-checkpoint` | `card-stack`, `team`, CLI через API |
| `team.json.summary`/`agentUsage`/`appliedUsageKeys` | team runner под run-lock, через `team-state.writeTeamRecord` | CLI, resume, человек |
| `board.db` status/flow/stack_run | `Board` | team, CLI, graph |
| live CLI gate | CLI/team wiring | человек, тесты |

Правила:

- `card-stack` не пишет `card.json` напрямую: reserve/complete идут через
  `card-checkpoint` под per-card lock и CAS.
- `card-stack` не пишет `team.json`: после complete он вызывает переданный
  team-callback (`onUsageRecorded`), а reconciliation и атомарную запись делает
  team-runner. Это сохраняет единственного writer-а `team.json`.
- `card-stack` не знает `workCost`/`leadCost`: перед каждой сессией он вызывает
  переданный `beforeSession` (закрытие team над budget/aggregate) и не хранит
  собственную копию cap. Это единственный pre-session seam, поэтому ни один из
  восьми call-site не может его пропустить.
- `Board` не читает `card.json`; `card-checkpoint` не пишет `board.db`.
- CLI не получает нового writer-а: только передаёт stack runtime и вызывает
  существующие API.
- Live gate — отдельный seam: откат = вернуть CLI-гейт и перестать передавать
  stack runtime; ledger/reconciliation/2c-reader остаются.

### 1.3. Инварианты и где проверяются

| # | Инвариант | Проверка |
|---|---|---|
| I1 | Перед каждой платной сессией есть durable pending с ключом, ролью, агентом, моделью, attempt, phase; pending не требует `sessionId`; complete без `sessionId` невозможен | C1/C2 unit; A1 |
| I2 | `usageKey` позиционный, уникальный, не переиспользуется после pending/retry; единственный переход — `pending → complete`; append-only без удаления/перенумерации | C1/C2; A1 |
| I3 | Pending не попадает в `appliedUsageKeys`; pending/unknown не дают `$0`; known zero остаётся known | C1–C5; A1/A5 |
| I4 | Каждая complete-запись применяется к одному `team.json` не более одного раза; delta + `agentUsage` + ключ пишутся одной атомарной записью tmp→rename | C4; A2/A3/A7 |
| I5 | Новый run поднимает прошлый ledger один раз до первой сессии; cap видит «прошлый + текущий + lead»; retry/новый run не обходят cap | C5; A4 |
| I6 | `summary.costKnown` false при unresolved pending или неизвестной применённой записи; same-run pending→complete пересчитывается, не остаётся липким | C4/C5; A5 |
| I7 | Per-agent budget берётся из registry, клампится к run-cap, применяется к каждой роли; unknown при `maxCost` — отказ до сессии; auto-lead только в `leadCost` | C6; A6 |
| I8 | До claim проверяются все роли stack и эффективная модель implementer (card-override, иначе local/paid; local — если может быть выбран); неизвестная цена при cap — ошибка до мутации board/worktree/card | C6; A6 |
| I9 | 2b не ослаблен: gate/merge/accept, sequential implementing, lock+CAS, hash guard, resume, cancel, external merge, `flow=session` parity; board v7 и `card.json version=1` | C10 (A12/A13), targeted 2b-набор |
| I10 | Live flow включается только после A1–A7; откат — CLI-гейт + остановка передачи stack runtime; runtime kill switch не добавляется | C7/C8/C10; L9 |
| I11 | Каждая платная сессия stack проходит pre-session гейт, который видит агрегат `workCost + leadCost + knownness`; отказ гейта не создаёт pending и не вызывает `executor.run` | C2/C6/C7; A4 |
| I12 | Knownness пересчитывается из ledger + applied keys; pending блокирует только пока unresolved, genuine unknown не «лечится» | C4/C6/C7; A2/A5 |
| I13 | Ошибка записи `team.json` на card-пути fail-closed: следующая сессия не открывается; warning — только не-card пути | C4/C7; A2 |

### 1.4. Reconciliation: точный контур, порядок и fail-closed

Один контур, без нового хранилища и без второго writer-а. Порядок денег
зафиксирован, чтобы prior не попал в cap дважды (M1), а knownness не «залип»
(M2/M3):

1. **Run-level импорт до цикла задач (M5).** Сразу после lock и чтения
   `team.json`, до первой платной сессии (в том числе до session-задач):
   - прочитать `card.json.usage` **каждой выбранной stack-задачи** с
     `stack_run` (record + `--team-tasks`);
   - **scope applied-ключей (Minor 4):** каждый ключ из `appliedUsageKeys`
     разбирается как `${stackRun}/${taskId}/${index}`; `card.json` задачи
     читается через `cardDirFor(projectDir, stackRun, taskId)` **даже если
     задача не выбрана**. Отсутствующая/несовпадающая complete-запись —
     `invalid_checkpoint`. Импорт/cap при этом читают **только выбранные**
     задачи; resume подмножества не переприменяет ключи невыбранных карточек;
   - применить reconciliation только к ключам, которых нет в
     `appliedUsageKeys`, одной атомарной записью `team.json`; обновить
     `workCost`/`agentUsage`;
   - pending только помечает unknown в per-agent unresolved set, ключ не
     добавляет и `agentUsage` не мутирует;
   - если запись `team.json` не удалась — остановиться до первой сессии
     (fail-closed, m1); board/worktree/card не мутируют.
2. **Cap = агрегат после импорта.** `spent = workCost + leadCost`. Knownness
   разделён (Major 3): `recomputedCardKnown` — из `card.json.usage` + applied
   keys; `persistedAgentUsageKnown` — из persisted `agentUsage`
   (`costKnown=true` у каждого агента); `leadCostKnown` — отдельно. Итог:
   `costKnown = recomputedCardKnown && persistedAgentUsageKnown &&
   leadCostKnown && unresolvedPending == 0`. Card-часть можно пересчитать,
   non-card (session) unknown из `agentUsage` не сбрасывается: unknown сессии
   остаётся `false`, пока не станет known (AND, не перезапись).
   Prior входит ровно один раз: новый run — через applied keys, resume того же
   run — через persisted summary, но не обоими путями.
3. **Стоп до claim.** Если cap неизвестен/достигнут или бюджет роли превышен:
   `team.json` уже содержит импорт (checkpoint team, не board),
   `budget.stop(reason)`, вернуть `skipped`/`blocked` без claim, worktree,
   `card.json` и без платной сессии. A4/A6 требуют именно отсутствия сессии и
   мутаций board/card.
4. **Перед каждой сессией (K1/m2).** `beforeSession` из `card-stack` вызывает
   team-гейт: сначала добирает ещё не применённые complete-ключи той же
   атомарной записью, затем проверяет `spent >= cap` и `costKnown=false`
   (включая unresolved pending). Гейт видит `workCost + leadCost + knownness`
   и вызывается на **каждой** из восьми сессий — до reserve и до
   `executor.run`. Отказ → `budget.stop(reason)`, `costCapped=true` в
   `team.json`, сессия не открывается, pending не создаётся. Hook обязателен,
   когда `maxCost !== undefined`: `runCardStack` (и team-путь до claim)
   проверяет его наличие до reserve/первого `executor.run`; без `maxCost` hook
   остаётся optional/no-op (Minor 5).
5. **Claim/worktree/start/attach** — существующий порядок 2b без изменений.
6. **Во время stack-сессии.** `card-stack`: reserve pending → execute (lock не
   держится) → complete той же записи → callback `onUsageRecorded(card)`.
   Team-callback применяет новые ключи, обновляет `workCost`/`agentUsage`,
   убирает ключ из per-agent unresolved set, пишет `team.json` один раз. Если
   запись не удалась — card-stack останавливается до следующей сессии
   (fail-closed, m1); `flow=session` сохраняет прежний warning-only путь.
7. **После stack-задачи.** Финальный reconciliation (идемпотентный no-op, если
   всё применено). `TaskRunResult.cost` = `result.cost` (новое known);
   team-loop **не добавляет** `result.cost` stack-задачи к `workCost` повторно,
   потому что delta уже применена reconciliation. Для `flow=session` loop
   работает как раньше; session-трата с `costKnown=false` остаётся `false` в
   `agentUsage` (AND) и переживает resume — это non-card unknown (Major 3).
   Stack-траты non-card knownness не трогают.
8. **Resume того же run (M1/M3, Major 3).** `appliedUsageKeys` загружаются из
   `team.json`; применённые ключи пропускаются. `workCost` берётся из
   persisted summary (не пересчитывается из ledger повторно). Knownness
   пересчитывается раздельно: `recomputedCardKnown` — из `card.json.usage` +
   applied keys (валидируются все упомянутые задачи, Minor 4);
   `persistedAgentUsageKnown` — из persisted `agentUsage`; `leadCostKnown` — из
   persisted summary. Итог: `summary.costKnown = recomputedCardKnown &&
   persistedAgentUsageKnown && leadCostKnown && unresolvedPending == 0`.
   Unknown session-траты не теряются: card-пересчёт не может сделать её known.
   Applied-ключ без matching complete-записи — `invalid_checkpoint`.
9. **Новый run с прошлым `stack_run`.** `appliedUsageKeys` нового файла пуст,
   `workCost = 0`; run-level импорт шага 1 добавляет prior ровно один раз в
   **этот** `team.json`; исторические `team.json` не переписываются.

Окна падения:

| Окно | Что durable | Что делает resume |
|---|---|---|
| pending → crash до complete | pending в `card.json`, нет ключа в team | pending остаётся unknown; retry резервирует новый ключ; с cap новая сессия запрещена |
| complete → crash до team.json | complete в `card.json`, ключа нет | reconciliation применяет delta один раз; повторный resume — no-op |
| team.json записан → crash | ключ и delta есть | ключ пропускается; сумма не меняется |
| team.json не записался во время card-сессии | complete в card, ключа в team нет | fail-closed: следующая сессия не открывается; resume применяет delta один раз |
| card/team расходятся по applied-ключу | ключ есть, complete-записи нет (или наоборот) | `invalid_checkpoint` до новой сессии; сумма молча не пересчитывается |

### 1.5. Как симулируются падения без платных вызовов

Все тесты C1–C8 используют fake executor, который возвращает
`StepExecution` с `sessionID`, `cost`, `costKnown` и не ходит в сеть. На
C5/C6 (до снятия guard'а) проверки идут через чистые helper'ы и seam'ы; на C7 —
end-to-end через `runCodingTeam` (§1.10).

- **Card → team crash (A2, m1).** Детерминированная инъекция: путь
  `.deus/runs/<runId>/team.json` временно занят каталогом, поэтому
  `writeTeamRecord` не может сделать rename. Card-сессия завершается и
  complete durable, а team-файл не получает ключ; **следующая сессия не
  открывается** (fail-closed), второй `executor.run` не вызывается. Каталог
  убирается, вызывается `--resume` того же run с fake executor; проверяется
  ровно одна delta/один ключ; второй resume не меняет сумму. Fallback без
  трюка с каталогом: seed card complete + team без ключа.
- **Team → resume (A3).** Seed `team.json` с ключом, delta и matching complete
  card; `--resume` с fake executor, который падает при любом вызове.
  Проверяется, что executor не вызван, `summary.cost`/`agentUsage` не
  изменились, ключ не задублирован.
- **Pending crash (A1/A5).** Fake executor бросает исключение после reserve;
  проверяется pending без `sessionId`/`cost`, `costKnown=false`; retry получает
  новый ключ; `agentUsage.sessions` не увеличен.
- **Fault до claim (A6).** `preflightCostCap`/budget-проверка с неизвестной
  моделью/ценой; проверяется, что board status, worktree и `card.json` не
  изменились и executor не вызван.
- **Pre-session cap (K1/M1).** Fake executor возвращает known cost; первая
  сессия доводит `workCost + leadCost` до cap; вторая сессия не вызывается,
  `team.json.summary.costCapped=true`, `costKnown` не врёт. Отдельно:
  prior `$0.3` при cap `$0.5` → сессия разрешена; prior `$0.6` → стоп до
  claim; resume не удваивает applied prior.
- **Sticky unknown (M2/M3).** Pending того же ключа, затем known complete в
  том же прогоне → следующая сессия агента разрешена, `summary.costKnown=true`;
  genuine unknown complete остаётся `false` и при cap блокирует сессию.
- **Run-level prior до session-задачи (M5).** В selection есть session-задача и
  stack-задача с prior `>= cap`; executor не вызван ни для одной, board status
  не изменился, per-card worktree/`card.json` не созданы.

### 1.6. Альтернативы и почему отклонены

| Развилка | Выбрано | Почему не иначе |
|---|---|---|
| Источник истины по стоимости | `card.json.usage` — durable ledger; `team.json` — агрегат run | `team.json` не знает сессий карточки; иначе cross-run resume/evidence теряют источник |
| Cap | агрегат по `team.json` + прошлый ledger + lead | локальный счётчик mini-stack обходится новым run/retry |
| Pending | unknown, не `$0` | `$0` позволял бы обходить cap и врать о трате |
| Хранилище | одно optional-поле `appliedUsageKeys` в `team.json` | отдельная cost-БД/миграции — новый source of truth вне scope |
| Применение pending | только complete, в той же атомарной записи | ранний ключ потерял бы позднюю complete-стоимость |
| Live smoke | **один** `runId`/`team.json` на обе карточки, `--team-parallel 1`, resume того же run | два runId = два независимых `summary` cap; каждая могла бы потратить $0.5, общий бюджет был бы ложным |
| Live CLI | снять только CLI-запрет и передать runtime | одного снятия `cost_not_ready` мало: без runtime карточка падает `flow=stack disabled` |
| Откат live | вернуть CLI-гейт + остановить передачу runtime | runtime kill switch не добавляется (OQ6); 2c-reader остаётся |
| Preflight моделей | до claim, read-only | иначе неизвестная цена тратит деньги/мутирует board/worktree/card |
| Место pre-session гейта (K1) | один seam `sessionWithUsage` перед reserve/execute | восемь отдельных проверок легко пропустить в одном call-site; seam покрывает все роли |
| Knownness агента (M2) | per-agent unresolved set из ledger+applied keys | `addAgentUsage(costKnown=false)` необратим: транзиентный pending навсегда заблокировал бы агента |
| Knownness run (M3) | пересчёт из `card.json.usage` + applied keys на resume | наследование `summary.costKnown` оставляет ложный `false` после разрешённого pending |
| Снятие guard'ов (M4) | C5/C6 — seam'ы без снятия; C7 — оба guard'а + end-to-end | раньше C7 нет работающего aggregate-гейта; снятие раньше открыло бы трату без cap/preflight |

### 1.7. Бюджет сложности

- Новое хранилище не вводится; нового writer-а нет.
- В `team.json` — одно optional-поле `appliedUsageKeys`.
- В `card.json` — один переход `pending → complete`, без удаления/перенумерации;
  `version` остаётся 1.
- Один reconciliation-контур; team-callback из `card-stack` в team, без
  дублирования логики на каждом call-site.
- Схема `board.db` не меняется; новых CLI-команд/флагов/exit-кодов нет.
- Новая зависимость не нужна.
- Live smoke не добавляет кода: только использует уже существующие
  `--board-flow`, `--team-tasks`, `--team-parallel`, `--max-cost`, `--resume`.

### 1.8. Live smoke: $0.5 — порог остановки, не жёсткий потолок

**Решение (синхронизировано с SPEC OQ1/§7.6/A10):** общий бюджет live smoke —
`$0.5` (USD) **порог остановки**. Существующая семантика `--max-cost` не даёт
стартовать новой платной сессии, когда известная трата достигла/превысила
порог. Фактическая трата может превысить порог не более чем на одну сессию;
математическая гарантия `≤ $0.5` не обещается. Pre-session estimate,
provider-side limit или иной механизм жёсткого потолка не добавляются.
Evidence фиксирует фактическую сумму (known/unknown), стоимость **каждой**
сессии и возможный перелёт одной сессии.

Организация (не меняется): обе live-карточки живут в одном team-run (один
`runId`, один `team.json`), запускаются последовательно `--team-parallel 1` и с
явным `--team-tasks`, а вторая и третья команды идут через `--resume <runId>`.
На каждом вызове передаётся `--max-cost 0.5`.

Почему так:

- cap в коде считается из `team.json.summary` и `workCost`/`leadCost`
  (`team.ts` ~2523–2554); при `--resume` прошлая сумма загружается, поэтому
  карточка 2 видит трату карточки 1;
- run-level reconciliation импортирует прошлый ledger до первой сессии,
  поэтому cap видит и незавершённые/прошлые сессии;
- два разных `runId` дали бы два независимых `summary`, и «общий $0.5» был бы
  необеспеченным; поэтому один run;
- `--team-parallel 1` и `--team-tasks` делают порядок детерминированным: card 1
  не пересекается с card 2, in-memory cap не зависит от гонки.

Сценарий (подробно в C10):

1. card 1 (`flow=stack`, без вопросов): `--team-tasks <id1>` → auto-approval →
   implementing → verifying → closing → внешний merge/accept → `done`.
2. card 2 (`flow=stack_strict`): `--resume <runId> --team-tasks <id2>` →
   `awaiting_spec` (discover-сессия уже оплачена и учтена).
3. `--board-task spec-ready --board-id <id2>`.
4. `--resume <runId> --team-tasks <id2>` → implementing → verifying → closing →
   внешний merge/accept → `done`.

Если после card 1 остаток меньше цены следующей сессии или цена модели
неизвестна, preflight/cap останавливает **до** сессии; evidence фиксирует
cost-stop (exit 1), а не ложный `done`. Known-часть может превысить `$0.5` не
более чем на одну сессию; evidence записывает фактическую сумму и стоимость
каждой сессии, а не заявляет жёсткий потолок.

### 1.9. Точки отказа и деградация (сводно)

| Ситуация | Поведение |
|---|---|
| Pending после падения | unknown, не `$0`; новый ключ на retry; с cap новая paid-сессия не стартует; без cap прогон продолжается с `costKnown=false` |
| Complete в card, team не применён | resume/новый run применяет delta один раз; повторный resume — no-op |
| Team уже применён | ключ пропускается; сумма не меняется |
| Расхождение card/team по applied-ключу | не пересчитывать молча; `invalid_checkpoint` до новой сессии |
| `team.json` не удалось записать | card-путь fail-closed: следующая сессия не открывается, второй `executor.run` не вызывается; warning только для не-card путей; card ledger durable; следующая сверка идемпотентна; ложного `costKnown=true` нет |
| Битый/невалидный `appliedUsageKeys` | `invalid_checkpoint` до новой сессии; ручное восстановление |
| Unknown/pending при cap | cost-stop exit 1; новые paid-сессии запрещены; resume без новых сессий разрешён; `--no-max-cost` снимает только глобальный cap |
| Preflight неизвестной модели/цены при cap | ошибка до claim; board/worktree/card не мутируют; стоимость не появляется |
| Отказ live-гейта | новые stack-карточки `invalid_input`; существующие останавливаются до claim/сессии; `stack_run`/ledger/board сохраняются |
| Live smoke упал/прерван | blocked/interrupted по существующим правилам; evidence и потраченный бюджет видны; retry в рамках бюджета; ложного `done`/live evidence нет |

### 1.10. Порядок снятия guard'ов (M4)

Единственный разрыв цикла C5/C6 ↔ C7: guard'ы `cost_not_ready`
(`runCardStack` при `maxCost !== undefined` и `runCodingTeam` при active
stack + `maxCost`) остаются на месте до C7.

- **C5/C6** проверяют свои функции на чистых helper'ах и seam'ах: run-level
  импорт prior, расчёт cap, per-agent unresolved set, preflight моделей — **без**
  снятия guard'а и без end-to-end `--max-cost` через `runCodingTeam`. Их DoD
  достижим: guard не мешает unit-вызовам helper'ов.
- **C7** в одной карточке: снимает **оба** guard'а, подключает aggregate
  `beforeSession`-гейт (`workCost + leadCost + knownness`) и preflight/budget из
  C6, возвращает стоимость stack-результата. End-to-end тесты K1/M1/M2/M3/M5 и
  A4/A5/A6 живут здесь.
- **C8** (live CLI) — только после C7; до C8 живой stack-путь недоступен (CLI
  отклоняет flow), поэтому ни одна карточка не оставляет живой stack без
  cap/preflight.
- **Инвариант:** guard не снимается ни в одной карточке раньше, чем работает
  гейт, который его заменяет. Проверка C7: `grep -rn "cost_not_ready" src/v2`
  пуст, и каждый `executor.run` stack-пути предшествует `beforeSession`.

## 2. Карта зависимостей

| Карточка | Зависит от | Разблокирует | A / SPEC |
|---|---|---|---|
| C1 ledger pending/complete | — | C2, C3 | A1 (часть), S1, §7.1, §9.2 |
| C2 reserve/complete на 8 call-site | C1 | C3, C6, C7 | A1, A5, S1 |
| C3 стоимость `CardStackResult` | C1, C2 | C4, C5 | A1, A5, §7.3 |
| C4 reconciliation + `appliedUsageKeys` | C3 | C5, C6, C7 | A2, A3, A7, S2/S5 |
| C5 прошлый ledger + cap | C4 | C6, C7 | A4, A5, S3 |
| C6 per-agent budget + preflight | C5 | C7, C8 | A6, S4 |
| C7 снятие обоих guard'ов + aggregate gate | C2–C6 | C8, C10 | A4, A5, A6, A8 (предусловие), S6 |
| C8 live CLI + stack runtime | C7 | C9, C9b, C10 | A8, S6 |
| C9 docs/C16/README/help | C8 | C9b, C10 | A9, S7 |
| C9b claim-holder `assignee` — bookkeeping на `spec-ready`/resume | C8, C9 | C10 | A10, S6, §7.6, §8.3 п.8 |
| C10 финальный гейт + live smoke | C1–C9, C9b | — | A1–A13, S7 |

Циклов нет. Все карточки линейны; параллельного исполнения нет. C10 не может
быть выполнен до C1–C9 и C9b: live-гейт требует зелёных A1–A7, отчёт — docs
delta, а A10 — сквозной `awaiting_spec`→`spec-ready`→`resume`.
Guard'ы `cost_not_ready` снимаются только в C7 (§1.10); до C7 живого stack-пути
нет (CLI выключен до C8), поэтому порядок не оставляет окно траты.

---

## C1. Ledger pending/complete в `card-checkpoint`

**Status:** [x] done

**Type:** `exploratory`

**Трассировка:** A1 (часть), S1, §7.1, §9.2 п.1–2/5, §11.5 п.1/4.

**Files:** `src/v2/card-checkpoint.ts`,
`src/__tests__/v2/card-checkpoint.test.ts`.

**Зачем? (Goal)** Сейчас `appendUsage` умеет только дописывать complete-запись, а
валидация требует непустой `sessionId` у любой записи. Pending, записанный до
сессии, физически не может иметь настоящий `sessionId`, поэтому без изменения
контракта S1/A1 невыполнимы. Нужен ровно один переход `pending → complete` и
валидация, которая делает запрещённые состояния непредставимыми.

**Что?**

- `CardUsage.sessionId` становится optional (`sessionId?: string`).
- Валидация `validateUsage`:
  - `pending`: `sessionId` отсутствует или пустая строка; `cost` отсутствует;
    `costKnown === false`; `state === "pending"`;
  - `complete`: `sessionId` непустой; `state === "complete"`;
    `costKnown === true` требует finite non-negative `cost`;
    `costKnown === false` требует отсутствия `cost`;
  - `usageKey` остаётся позиционным
    `${stackRun}/${taskId}/${index + 1}`, дубликаты запрещены;
  - `role`, `agent`, `model`, `attempt >= 1`, `phase`, `recordedAt` —
    обязательны для обоих состояний.
- Добавить чистые helper'ы (без файлового I/O, вызывающий пишет через
  `updateCard`):
  - `reserveUsage(card, input): { card: CardCheckpoint; usageKey: string }` —
    добавляет pending в конец, ключ = `usage.length + 1`, вход не содержит
    `sessionId`/`cost`; `costKnown` всегда `false`;
  - `completeUsage(card, usageKey, input): CardCheckpoint` — находит запись по
    ключу; требует `state === "pending"`; ставит `sessionId`, `cost`/
    `costKnown`, `state="complete"`; сохраняет `recordedAt` резерва; не меняет
    порядок и не удаляет записи; missing/complete/чужой ключ —
    `invalid_input`/`invalid_checkpoint`;
  - повторный `completeUsage` с тем же ключом не является успехом (кроме
    идемпотентного no-op на уровне вызывающего, C2).
- `appendUsage` остаётся временно только как legacy-путь для старых тестов;
  после C2 он удаляется, чтобы не было второго способа записи complete без
  pending. В C1 он не используется новыми call-site.
- `version` остаётся 1; complete-записи 2a/2b читаются без миграции; pending —
  новая допустимая запись того же version; unknown-поля сохраняются при RMW.
- Никаких прямых `writeCard` из helper'ов: только `updateCard`/`withCardLock`.

**Как?**

1. Расширить тип и `validateUsage`; сначала обновить существующие фикстуры,
   чтобы complete-записи остались валидными.
2. Добавить `reserveUsage`/`completeUsage` рядом с `appendUsage`.
3. Покрыть unit-тестами все запрещённые состояния и переход.
4. Проверить 2a-фикстуру и unknown-поля; не менять байтовый формат.

**Зависимости:** нет.

**Как проверить?**

```bash
node --import tsx --test src/__tests__/v2/card-checkpoint.test.ts
npm run typecheck
```

Тесты: `accepts a pending usage entry without sessionId`;
`rejects a complete entry without sessionId`; `rejects a pending entry that
carries cost`; `rejects costKnown=true without cost`; `completes the same key
exactly once`; `allocates a new key after a pending retry`; `keeps the 2a
fixture readable`; `preserves unknown fields across reserve/complete`.

**Definition of Done:** pending валиден без `sessionId`; complete без
`sessionId` — `invalid_checkpoint`; pending с `cost` — `invalid_checkpoint`;
`reserveUsage`/`completeUsage` экспортированы, не пишут файл; 2a/2b complete
читаются; `npm run typecheck` — 0.

**Деградация/откат:** ошибка валидации → `invalid_checkpoint` до сессии;
откат — вернуть прежний обязательный `sessionId`/`appendUsage`, complete-ledger
2a/2b остаётся читаемым. Pending-записи, созданные 2c, под старым reader'ом
будут `invalid_checkpoint` (OQ7 a) — это известное ограничение полного отката.

**Риски:** слишком слабая валидация пропустит complete без `sessionId` или
pending с ценой; закрывается тестами на запрещённые состояния. Слишком строгая
сломает 2a-фикстуру; закрывается фикстурой.

---

## C2. Reserve/complete на всех восьми call-site ролей

**Status:** [x] done

**Type:** `exploratory`

**Трассировка:** A1, A5 (pending после падения), S1, §9.2 п.1–2/5.

**Files:** `src/v2/card-stack.ts`, `src/v2/card-checkpoint.ts`,
`src/__tests__/v2/card-stack.test.ts`,
`src/__tests__/v2/card-checkpoint.test.ts`.

**Зачем? (Goal)** API ledger без подключения не защищает ни одной сессии. Сейчас
`appendSessionUsage` пишет complete только после `executor.run`, поэтому
падение до/во время сессии не оставляет pending-evidence, а retry не получает
новый ключ. Нужно, чтобы каждая платная сессия резервировала ключ **до**
запуска и завершала ту же запись после.

**Что?**

- Заменить `appendSessionUsage` на helper `sessionWithUsage(options, snapshot,
  step, index, role)`:
  1. **reserve** через `updateCard` (per-card lock/CAS): `reserveUsage` с
     `role`, `agent`, `model`, `attempt`, `phase` из текущего card; получить
     `usageKey`; при `CardConflictError` — один re-read/retry; если card
     `cancelled` — вернуть cancelled без сессии (`assertNotCancelled` остаётся
     первым guard'ом);
  2. **execute** вне lock: `execute(options, step, index)`, где `index`
     вычислен до резервирования (как раньше `card.usage.length`);
  3. **complete** через `updateCard`: если `execution.sessionID` непустой —
     `completeUsage(usageKey, { sessionId, cost, costKnown, attempt, phase })`;
     conflict — re-read и один retry; если запись уже complete с тем же
     `sessionId` — no-op; статус `cancelled` сохраняется;
  4. если `sessionID` пуст (executor упал до сессии) — **оставить pending**;
     не писать complete, не подставлять `$0`;
  5. после complete вызвать `options.onUsageRecorded?.(written.card)` (hook
     появится в C6; в C2 он optional и no-op).
- `CardStackOptions.beforeSession?: (input: { role: string; agent: string;
  model: string; usageKey: string }) => { ok: boolean; reason?: string }`
  (контракт и смысл — §1.4 п.4). `sessionWithUsage` вызывает его **до** reserve
  и до `executor.run`; `ok:false` → synthetic failed `StepExecution` с reason,
  без pending-записи и без сессии; `undefined` — no-op, пока guard C7 на месте.
  Тип остаётся optional, но `runCardStack` fail-closed: при
  `options.maxCost !== undefined` отсутствие hook — ошибка (`blocked`/
  `invalid_input`) **до reserve и до любого `executor.run`** (Minor 5); без
  `maxCost` hook не требуется. C7 закрепляет это на team-пути.
- Перевести все восемь мест (роли и фазы сохранить):
  1. discover / `architect` (`card-stack.ts:782`);
  2. planning / `planner` (`:908`);
  3. plan_review / `reviewer` (`:1019`);
  4. implementing / `implementer` (`:1404`);
  5. verifying / `verifier` (`:1616`);
  6. card replan / `planner` (`:1780`);
  7. card plan review / `reviewer` (`:1852`);
  8. closing / `implementer` (`:2044`).
- Удалить `appendUsage` из импорта/call-site; `appendUsage` в
  `card-checkpoint` удаляется в этой карточке (C1 оставил его только как
  legacy). Grep не должен находить `appendUsage(` в `src/v2`.
- Pending пишется до `executor.run`, complete — после; lock не держится во
  время сессии.
- Ошибка reserve/complete → `blocked`/`failed` с понятной причиной; сессия не
  запускается, если reserve не удался.

**Как?**

1. Сначала helper + тест на discover; убедиться, что fake executor на входе
   видит pending.
2. Затем заменить остальные семь мест; каждый — короткая reserve/complete
   секция.
3. Проверить conflict/cancel сценарии: cancel между reserve и execute, cancel
   во время сессии, executor throw.
4. Удалить `appendUsage` и обновить тесты.

**Зависимости:** C1.

**Как проверить?**

```bash
node --import tsx --test src/__tests__/v2/card-stack.test.ts
node --import tsx --test src/__tests__/v2/card-checkpoint.test.ts
npm run typecheck
```

Тесты: `reserves a pending usage key before the session and completes it`
(fake executor на входе читает card: `state=pending`, `cost` отсутствует,
`costKnown=false`, ключ `${stackRun}/${taskId}/<n>`; после — `state=complete`,
`sessionId`, `cost`/`costKnown`); `leaves a pending entry when the executor
dies before a session`; `does not reuse a pending key on retry`;
`keeps cancelled status while completing an in-flight session`;
`covers all eight stack session call-sites` (полный flow + grep);
`calls the pre-session gate before reserve and executor.run`;
`leaves no pending when the gate denies a session`;
`requires beforeSession when maxCost is set and calls no executor` (Minor 5);
`does not append usage without a reservation`.

**Definition of Done:** все восемь сессий резервируют pending до `executor.run`
и завершают ту же запись; `beforeSession` вызывается до reserve на каждом
call-site, отказ не создаёт pending; при `maxCost` без hook ошибка до
reserve/`executor.run`; `appendUsage` больше не используется и удалён; pending
после падения остаётся unknown; retry получает новый ключ; cancel сохраняет
`cancelled`; `npm run typecheck` — 0.

**Деградация/откат:** если complete не удался — card остаётся с pending и
`blocked/failed`; стоимость не теряется и не превращается в 0; следующая
сверка идемпотентна. Откат — вернуть `appendSessionUsage`, но тогда A1/A5 не
выполнены; план не считает 2c закрытым.

**Риски:** гонка cancel/reserve может открыть сессию после отмены; закрывается
повторной проверкой card под lock и тестом. Ошибка в позиционном ключе
сломает unique/sequence; закрывается тестом retry.

---

## C3. Стоимость `CardStackResult`: только новое, unknown ≠ 0

**Status:** [x] done

**Type:** `exploratory`

**Трассировка:** A1, A5, §7.3, §9.1, §11.5 п.3–4.

**Files:** `src/v2/card-stack.ts`,
`src/__tests__/v2/card-stack.test.ts`.

**Зачем? (Goal)** `CardStackResult` сейчас не несёт стоимость, поэтому team вынужден
ставить `costKnown=false` на любой stack-результат. Нужно отдавать новую
известную стоимость этой попытки и честный knownness, не дублируя прошлый
ledger (его поднимает C5).

**Что?**

- Добавить в `CardStackResult`:
  - `cost?: number` — сумма `cost` новых **complete known** записей,
    появившихся за этот вызов; past ledger не входит;
  - `costKnown: boolean` — `true` только если наблюдаемый ledger карточки
    целиком known: все записи `complete` и `costKnown=true`; нет pending;
    card читается.
- В `runCardStack` запомнить `initialUsageCount` после чтения snapshot; после
  `dispatch` вычислить `newEntries = card.usage.slice(initialUsageCount)`:
  - `cost` = сумма known complete new entries;
  - unknown/pending new entries → `costKnown=false`;
  - known zero (free-модель) → `cost=0`, `costKnown=true`;
  - prior complete known не попадает в `cost`, но не делает knownness false.
- Обновить все возвраты `result(...)`: early guard без card → `cost=0`,
  `costKnown=false`; recovery без сессии при пустом/known ledger → `cost=0`,
  `costKnown=true`; при pending/unknown в ledger → `false`.
- `TaskRunResult` (team) позже берёт эти поля; C3 не меняет team summary.

**Как?**

1. Добавить поля и helper `ledgerKnown(card.usage)`.
2. Захватить initial count в `runCardStack`, прикрепить cost/known к результату
   после `dispatch` (не в каждом `return`).
3. Покрыть тесты fake executor с known, known zero, unknown и pending.

**Зависимости:** C1, C2.

**Как проверить?**

```bash
node --import tsx --test src/__tests__/v2/card-stack.test.ts
npm run typecheck
```

Тесты: `reports only the new cost of this invocation`;
`does not count a prior complete entry in result.cost`;
`reports unknown when the ledger has a pending entry`;
`reports known zero for a free model`;
`returns unknown when the ledger is unreadable`.

**Definition of Done:** `CardStackResult.cost/costKnown` заполнены на всех
путях; past ledger не дублируется; pending/unknown → `costKnown=false`;
known zero → `true`; `npm run typecheck` — 0.

**Деградация/откат:** если card нечитаем, result unknown, не known zero;
стоимость не выдумывается. Откат — убрать поля, team снова fail-closed
`costKnown=false`, но 2c не закрыт.

**Риски:** легко посчитать весь ledger вместо новых записей; тест с prior
complete это ловит. Pending, завершившийся в том же вызове, должен исчезнуть из
newEntries как pending, но его complete-cost войдёт; тест same-run.

---

## C4. Reconciliation `card.json → team.json`, `appliedUsageKeys`, атомарность

**Status:** [x] done

**Type:** `exploratory`

**Трассировка:** A2, A3, A7, S2, S5, §7.2, §9.2, §11.5 п.1–3/6.

**Files:** `src/v2/team.ts`, `src/v2/team-state.ts`,
`src/__tests__/v2/team.test.ts`.

**Зачем? (Goal)** Complete-запись durable в `card.json`, но `team.json` её не видит:
`summary.cost`/`agentUsage` не сверяются, exactly-once не обеспечен. Нужен
единственный reconciliation-контур и optional-массив применённых ключей,
который переживает resume.

**Что?**

- `TeamRunSummary.appliedUsageKeys?: string[]`:
  - отсутствие читается как `[]`;
  - значение обязано быть массивом строк; дубликаты и не-строки —
    `invalid_checkpoint`;
  - старый `team.json` без поля читается; `awaitingSpec` и прочие поля не
    регрессируют.
- Pure-helper `reconcileLedger(state, entries)` (в `team.ts` или рядом с
  `team-state` — один контур, без нового модуля):
  - `state`: `appliedKeys`, `workCost`, `workCostKnown`, `agentUsage`,
    `pendingByAgent: Map<string, Set<string>>`;
  - applied-ключ обязан иметь matching `complete`-запись в card; иначе
    `invalid_checkpoint` (card/team разошлись);
  - новый complete known: добавить `cost` в `workCost`, `addAgentUsage(cost,
    true)`, ключ в applied;
  - новый complete unknown: денег не добавлять, `addAgentUsage(undefined,
    false)`/known=false, ключ в applied, `workCostKnown=false`;
  - pending: ключ **не** добавлять, `agentUsage` **не** мутировать;
    `pendingByAgent.get(agent).add(key)` (sessions не увеличивать). При
    последующем complete того же ключа убрать ключ из set — knownness агента и
    run пересчитывается, не липнет (M2). Genuine unknown complete остаётся
    `costKnown=false` навсегда;
  - `usageForAgent(agent)` возвращает view с `costKnown=false`, пока set агента
    непуст, но не пишет это в `agentUsage`.
- Pure-helper `recomputeCardKnown(state, ledgers)` (M3, Major 3): `true`,
  если все applied-ключи имеют matching complete с `costKnown=true` и нет
  unresolved pending; unknown-запись или pending даёт `false`. Missing/mismatch
  — `invalid_checkpoint`, а не молчаливый `false`.
- Pure-helper `persistedAgentUsageKnown(agentUsage)` (Major 3): `true`, только
  если у каждого persisted агента `costKnown=true`. Это non-card часть:
  session-unknown остаётся `false` и не «лечится» пересчётом card-ledger.
- **Scope applied-ключей (Minor 4).** Валидация/`recomputeCardKnown` читают
  `card.json` каждой задачи, чей `taskId` закодирован в applied-ключе
  (`cardDirFor(projectDir, stackRun, taskId)`), включая невыбранные; missing
  complete — `invalid_checkpoint`. Импорт/cap применяют только выбранные
  задачи (C5). Ключ без распознаваемого `taskId` — `invalid_checkpoint`.
- `team.ts`:
  - `appliedUsageKeys = new Set(resumeRecord?.summary.appliedUsageKeys ?? [])`;
  - `pendingByAgent = new Map<string, Set<string>>()`; pending не пишется в
    `agentUsage`;
  - `persistRun` пишет `appliedUsageKeys` (детерминированно, один раз) в том
    же `writeTeamRecord`, что `summary`/`agentUsage`; частичной записи нет;
    возвращает `{ ok, error? }`;
  - `applyCardLedger(snapshot)` вызывает pure-helper и `persistRun` **один раз
    на пачку**, возвращает успех/ошибку; на card/stack-пути ошибка записи →
    `budget.stop` и следующая сессия не открывается (fail-closed, m1); на
    `flow=session` остаётся warning, как раньше;
  - `budget.known()` учитывает `pendingByAgent` (любой непустой set → false);
  - `summary.costKnown = recomputedCardKnown && persistedAgentUsageKnown &&
    leadCostKnown && unresolvedPending == 0`; на resume card-часть
    пересчитывается `recomputeCardKnown` (M3), `agentUsage` читается из
    persisted summary (Major 3), а не берётся `workCostKnown` из prior
    summary;
  - loop: для stack-задачи `result.cost` **не** добавляется к `workCost`
    повторно (delta уже применена reconciliation); `costKnown===false` всё
    равно распространяется. Для `flow=session` поведение прежнее.
- Сверка перед каждой stack-сессией и после каждой complete (через callback
  C6), плюс финальная сверка после `runCardStack`.
- Исторические `team.json` не переписываются; exactly-once — в пределах одного
  файла. Новый run получает свой пустой applied-set (C5).

**Как?**

1. Расширить тип/валидацию `TeamRunSummary`.
2. Реализовать pure-helper и unit-тесты на все строки таблицы §7.2.
3. Подключить к `runCodingTeam`/`runStackTask`; `persistRun` — единственная
   запись.
4. Добавить fault-injection A2/A3 (см. §1.5) и A7.

**Зависимости:** C3.

**Как проверить?**

```bash
node --import tsx --test src/__tests__/v2/team.test.ts
node --import tsx --test src/__tests__/v2/card-stack.test.ts
npm run typecheck
```

Тесты: `applies a completed card entry exactly once after a crash before
team.json` (A2); `does not re-apply a key already present in team.json` (A3);
`rejects appliedUsageKeys that have no matching complete card entry`;
`does not apply a pending key`; `reads a legacy team.json without
appliedUsageKeys`; `refuses a malformed appliedUsageKeys` (A7);
`writes the delta, agentUsage and key in one atomic record`;
`does not double-count a stack result already reconciled`;
`clears a per-agent pending marker when the same key completes`;
`keeps a genuine unknown after later known sessions`;
`recomputes summary.costKnown from the card ledger on resume`;
`keeps a session-task unknown separate from card knownness` (Major 3: mixed run —
session-задача `costKnown=false` + stack-карточка; `recomputeCardKnown=true`, но
`persistedAgentUsageKnown=false` → `summary.costKnown=false`, card-ledger не
«лечит» session-unknown);
`validates applied keys of unselected tasks` (Minor 4: card 1 applied, resume
только с card 2 — card 1 читается для валидации, без повторного применения);
`rejects a missing complete for an applied key` (Minor 4: у applied-ключа
невыбранной задачи нет matching complete → `invalid_checkpoint`, не молчаливый
false);
`does not open the next session when team.json cannot be written` (A2/m1).

**Definition of Done:** `appliedUsageKeys` читается/валидируется/пишется;
delta+agentUsage+ключ — одна запись; applied-ключ не применяется дважды;
pending не applied и не мутирует `agentUsage`; knownness пересчитывается, не
липнет; `summary.costKnown` — это `recomputedCardKnown &&
persistedAgentUsageKnown && leadCostKnown && unresolvedPending == 0`, поэтому
session-unknown переживает resume; валидация читает card всех задач из
applied-ключей (включая невыбранные); ошибка записи на card-пути не открывает
следующую сессию; A2/A3/A7 зелёные; `summary.awaitingSpec` не регрессирует;
`npm run typecheck` — 0.

**Деградация/откат:** при ошибке записи team — сессия не стартует, card
ledger остаётся audit; повторная сверка идемпотентна. Разошедшийся applied-ключ
→ `invalid_checkpoint`, не молчаливый пересчёт. Откат — перестать писать поле
(старые файлы читаются), но A2/A3/A7 не закрыты.

**Риски:** двойной счёт при одновременном `result.cost` и reconciliation;
закрывается loop-правилом «stack не добавляет result.cost» и тестом. Липкий
unknown; закрывается `pendingUsageKeys` и пересчётом при complete.
**False-known (Major 3):** пересчёт только card-ledger мог бы вернуть `true`
поверх session-unknown; закрывается разделением knownness
(`recomputedCardKnown && persistedAgentUsageKnown`) и тестом
`keeps a session-task unknown separate from card knownness`.
**Scope (Minor 4):** валидация только выбранных карточек дала бы либо ложный
`invalid_checkpoint`, либо пропуск проверки; закрывается чтением card по
`taskId` из applied-ключа и тестом `rejects a missing complete for an applied
key`.

---

## C5. Прошлый ledger в новый run и cap по агрегату

**Status:** [x] done

**Type:** `exploratory`

**Трассировка:** A4, A5, S3, §9.4, §11.5 п.3–4.

**Files:** `src/v2/team.ts`, `src/__tests__/v2/team.test.ts`.

**Зачем? (Goal)** Новый `--team-run` с существующим `stack_run` сейчас стартует с
`workCost=0`, поэтому прошлая трата не видна cap'у: retry/новый run обходит
`--max-cost`. Нужно поднять прошлый ledger до первой сессии и считать cap по
агрегату.

**Что?**

- **Run-level импорт до цикла задач (M5).** В `runCodingTeam` после lock и
  чтения `team.json`, до первой платной сессии и до `selectReadyTasks`-цикла:
  - собрать все выбранные stack-задачи с `stack_run` (record + `--team-tasks`);
  - `readCard` каждой; нечитаемая/чужая карточка → `blocked` до сессии;
  - построить prior view: complete known/unknown, pending; применить
    reconciliation (C4) только к неприменённым ключам, обновить
    `workCost`/`agentUsage`;
  - cap: `maxCost` задан и (prior unknown/pending или
    `workCost + leadCost >= cap`) → `budget.stop(reason)`, все задачи
    становятся `skipped` без claim/worktree/card/сессии;
  - без `maxCost` импорт всё равно происходит; pending/unknown даёт
    `costKnown=false`, но не блокирует.
- **M1: prior ровно один раз.** Новый run: `workCost = 0`, prior входит через
  applied keys шага выше. Resume того же run: `workCost` из persisted summary,
  повторного импорта применённых ключей нет. Оба пути не складываются.
- **Seam для тестов до C7.** Pure-helper
  `capDecision({ spent, costKnown, cap })` и
  `applyPriorLedgers(tasks, cards, state)` тестируются напрямую; guard
  `cost_not_ready` не снимается (§1.10). End-to-end `--max-cost` через
  `runCodingTeam` — C7.
- После claim/attach, перед первой сессией — идемпотентный `beforeSession`
  pre-step (C6/C7), чтобы гонка между run-level импортом и claim не открыла
  сессию.
- Resume того же run: `appliedUsageKeys` из prior summary; повторный импорт
  no-op.
- Новый run с новым `runId`: свой пустой applied-set; prior ledger
  импортируется ровно один раз в **этот** файл. Повторный запуск того же run
  не удваивает; второй новый run имеет такой же total в своём файле, а не
  двойной.
- `retry`/`cancel`/`reset-stack` сохраняют правила 2b: `stack_run` не
  перепривязывается; `reset-stack` создаёт новый `stack_run` и новый ledger.

**Как?**

1. Сначала pure-helper'ы: run-level сбор prior view и `capDecision`; unit-тесты
   «cap видит прошлое, сессия не разрешена».
2. Подключить reconciliation/import и `budget.stop` в run-level pre-loop.
3. Проверить resume/new-run/повторный запуск на helper-уровне; A4/A5.
4. Убедиться, что при `maxCost=0` preflight (`preflightCostCap`) срабатывает
   раньше и работа не начинается (unit).
5. End-to-end через `runCodingTeam` — C7; здесь guard остаётся (§1.10).

**Зависимости:** C4.

**Как проверить?**

```bash
node --import tsx --test src/__tests__/v2/team.test.ts
node --import tsx --test src/__tests__/v2/card-stack.test.ts
npm run typecheck
```

Тесты (helper/seam, guard не снят): `raises the prior card ledger before a
session and enforces --max-cost` (helper-уровень: prior `$0.3`/cap `$0.5` →
сессия разрешена; prior `$0.6` → стоп); `imports a prior known ledger once into
a new run`; `does not double-count on resume of the same run`;
`does not let a session task spend before a stack prior is imported` (M5);
`rejects a new run whose prior ledger is unknown under --max-cost` (A5);
`allows unknown without --max-cost but keeps costKnown=false`;
`starts no work at maxCost=0`.
End-to-end версии этих проверок — C7.

**Definition of Done:** prior ledger **всех выбранных** stack-задач поднят до
первой сессии/до цикла задач; cap видит прошлое+текущее+lead; prior входит
ровно один раз (new run vs resume); unknown/pending при cap — cost-stop без
сессии; без cap unknown не блокирует, но `costKnown=false`; повторный
resume/new-run не удваивает; guard не снят; `npm run typecheck` — 0.

**Деградация/откат:** если импорт не удался, новая сессия не открывается;
card ledger остаётся durable; следующая сверка идемпотентна. Откат — убрать
импорт, но cap снова обходится; 2c не закрыт.

**Риски:** preclaim импорт мутирует `team.json` до claim; это допустимый
checkpoint team, но не board/card; тест A6 проверяет отсутствие мутаций
board/worktree/card при неизвестной цене. Двойной счёт при resume; закрывается
applied-set.

---

## C6. Per-agent budget mini-stack, cost-preflight ролей и `usageForAgent` (M2)

**Status:** [x] done

**Type:** `exploratory`

**Трассировка:** A6, S4, §7.4/§7.5, §9.4, §11.5 п.5, Q5; M2 (§0.0),
§1.3 I7/I8/I12, §1.4 п.4/6, §1.10.

**Files:** `src/v2/team.ts`, `src/v2/card-stack.ts`,
`src/__tests__/v2/team.test.ts`, `src/__tests__/v2/card-stack.test.ts`.

**Зачем? (Goal)** `card-stack` не получает registry-budget, а
`assertStackAvailability` проверяет только доступность ролей, не цену. Без
cost-preflight и per-agent бюджета снятие `cost_not_ready` в C7 откроет платную
сессию без проверки лимита агента. Одновременно транзиентный pending не должен
навсегда делать агента unknown (M2): нужен read-only `usageForAgent`, а не
мутация `agentUsage`.

**Что?**

- **Единый резолвер модели (Major 1).** Один `modelFor` на команду, построенный
  на существующем `resolveStepModel` (`model.ts:94`): порядок `explicitModel` →
  `stepModels` → `step.model` → `profile` → registry → run-model, то есть
  ровно как `--pipeline stack`. Роль-модель берётся из registry через
  `step.agent`, а не отдельной inline-таблицей. Правило: **ни один** call-site
  не собирает модель роли inline.
  - `modelFor(step)` — единственная функция для preflight, `SessionExecutor`
    (`modelFor`), `cardStack.modelFor` (C8) и ledger-записи
    `card.json.usage[].model`.
  - `cardStack.modelFor` на stack-пути **обязателен** (required в типе
    `CardStackOptions`); отсутствие — ошибка до claim, а не тихий fallback на
    `options.model`.
  - C6 принимает `modelFor` снаружи (team test seam) либо собирает тем же
    конструктором, что C8; сам inline-резолвер не заводит.
- **Cost-preflight до claim.** В `assertStackAvailability` (team.ts) добавить
  проверку цены для всех ролей stack и эффективной модели implementer:
  - модели ролей: `modelFor(step)` для architect, planner, reviewer, implementer,
    verifier (+ local implementer, если он может быть выбран) — та же функция,
    что увидит executor;
  - effective implementer — существующий `resolveImplementerModel` (card
    override → paid; без override — local/paid по Q5); та же модель, что увидят
    executor и ledger-запись;
  - при `maxCost` вызвать `preflightCostCap(maxCost, models, "stack card <id>")`;
    неизвестная цена → `TeamError("invalid_input", ...)` **до** claim;
  - `maxCost=0` → ошибка «starts no work» до claim;
  - отказ не мутирует board/worktree/`card.json` и не создаёт стоимость.
- **Per-agent budget через seam `beforeSession` (C2).**
  - `CardStackOptions` получает `budgetFor?: (agent) => AgentBudget | undefined`,
    `agentUsage: Record<string, AgentUsage>` и `maxCost?` (только для clamp).
  - `sessionWithUsage` уже вызывает `beforeSession({role, agent, model,
    usageKey})` на каждом из восьми call-site **до** reserve и `executor.run`
    (§1.2). В C6 team-closure проверяет per-agent бюджет:
    `agentBudgetError(clampBudget(budgetFor(agent), maxCost),
    usageForAgent(agentUsage, pendingByAgent, agent), agent, role)`.
  - `usageForAgent` (C4) — read-only view: `costKnown=false`, пока
    `pendingByAgent.get(agent)` непуст; **не пишет** флаг в `agentUsage`.
    Pending не мутирует `agentUsage` (M2), поэтому known complete того же ключа
    снимает маркер, и следующая сессия агента снова разрешена.
  - Отказ → synthetic denied до reserve/`executor.run`; сессия и pending не
    создаются, board → `blocked`, `done` не появляется.
  - `maxSteps` считает завершённые сессии; pending — нет.
  - `--no-max-cost` снимает только глобальный cap; registry-бюджеты остаются.
  - auto-lead не передаётся в card-stack; его стоимость остаётся
    `team.leadCost` и не входит в `agentUsage` mini-stack.
- **Genuine unknown (M2).** `complete_unknown` (`costKnown=false`) пишется в
  `agentUsage` штатно и остаётся `false` навсегда; pending-маркер его не
  «лечит». Known complete снимает только unresolved pending того же ключа.
- **Callback.** После complete `onUsageRecorded(card)` (C2) передаётся в team
  reconciliation (C4): применяет новые ключи, обновляет `workCost`/`agentUsage`,
  снимает pending. C6 подключает callback, но end-to-end его поведение
  проверяет C7.

**M4/§1.10 — guard ещё не снят.** C6 **не** удаляет `cost_not_ready` ни в
`runCardStack`, ни в `runCodingTeam`. Все проверки C6 — unit/seam: чистые
helper'ы (`preflightCostCap`, `usageForAgent`, `beforeSession`-closure) и
`runCardStack` с fake executor в обход guard'а. End-to-end
`--team-run --max-cost` появляется только в C7; отдельный регрессионный тест
подтверждает, что guard до C7 всё ещё срабатывает.

**Как?**

1. Собрать `modelFor` на базе `resolveStepModel` (profile/stepModels/registry +
   fallback `options.model`); сделать его обязательным входом
   stack-preflight, executor и ledger. Удалить inline-резолверы ролей.
2. Расширить `assertStackAvailability` cost-preflight'ом; тест «unknown price до
   claim, без мутаций».
3. Передать `budgetFor`/`agentUsage`/`maxCost` в `runCardStack`; per-agent
   проверку вынести в `beforeSession`-closure.
4. Покрыть M2: pending → complete known → следующая сессия разрешена; genuine
   unknown остаётся false; `usageForAgent` не мутирует `agentUsage`.
5. Проверить Q5: card override → paid; без override local; local-модель тоже
   префлайтится; профиль/`stepModels` даёт модель, отличную от run-model, и
   preflight видит именно её.
6. Добавить регрессию «guard `cost_not_ready` ещё на месте»; убедиться, что ни
   один тест C6 не запускает живой `--team-run`.

**Зависимости:** C5 (сверенный prior ledger и общий `agentUsage`).

**Как проверить?**

```bash
node --import tsx --test src/__tests__/v2/team.test.ts
node --import tsx --test src/__tests__/v2/card-stack.test.ts
node --import tsx --test src/__tests__/v2/registry.test.ts
node --import tsx --test src/__tests__/v2/pricing.test.ts
npm run typecheck
```

Тесты (unit/seam): `blocks a role before its session when maxSteps is reached`;
`blocks a role before its session when maxCost is unknown`;
`counts the prior card ledger in the agent budget`;
`preflights every stack role and the effective implementer before claim`;
`preflights a role model from the profile or stepModels` (Major 1: профиль/
`stepModels` задаёт модель ≠ run-model; preflight проверяет именно её, а не
`options.model`);
`fails before claim when a role model has unknown price` (Major 1: та же
профильная модель с неизвестной ценой при `--max-cost` → `invalid_input` до
claim/мутаций);
`records the executor model in the ledger` (Major 1: `card.json.usage[].model`
== модель preflight == модель, переданная в `executor.run`);
`fails before claim when a stack role model has unknown price and --max-cost is
set`; `keeps auto-lead cost out of the card ledger and agent budgets`;
`routes a card override to paid and local only without override`;
`uses the local implementer model when local can be selected`;
`allows the next session after a pending key completes known` (M2);
`keeps a genuine unknown model unknown for the agent` (M2);
`does not mutate agentUsage for an unresolved pending` (M2);
`keeps cost_not_ready as the guard before C7` (M4).

**Definition of Done:** модели ролей и effective implementer резолвятся одним
`modelFor` на базе `resolveStepModel` (profile/stepModels/registry); тот же
`modelFor` обязателен для executor, `cardStack.modelFor` и
`card.json.usage[].model`, inline `agentModels[roleAgent] ?? options.model` в
stack-preflight отсутствует; все роли stack и effective implementer
префлайтятся до claim; неизвестная цена при cap — `invalid_input` без мутаций
board/worktree/card; per-agent бюджет применяется в `beforeSession` перед каждой
сессией и видит prior ledger; `usageForAgent` скрывает knownness только пока
pending unresolved и не мутирует `agentUsage`; known complete разрешает
следующую сессию агента, genuine unknown остаётся false; `cost_not_ready` **не**
снят; тесты C6 — unit/seam, без `--team-run`; `npm run typecheck` — 0.

**Деградация/откат:** unknown cost при `maxCost` → отказ до сессии; без cap
unknown не блокирует, но бюджет `costKnown=false`. Откат — не передавать
budget/usage в card-stack; A6 не закрыт, guard остаётся. Молчаливое пропускание
per-agent проверки недопустимо: отказ `beforeSession` обязан остановить сессию.

**Риски:** неверная эффективная модель (local/paid) или расхождение
profile/`stepModels`/registry пропустит preflight — закрывается единым
`modelFor` на базе `resolveStepModel`, обязательным `cardStack.modelFor` и
тестами `preflights a role model from the profile or stepModels`,
`records the executor model in the ledger`. «Залипший» unknown агента навсегда
заблокирует роль — закрывается тем, что pending живёт в unresolved set, а не в
`agentUsage`, и снимается complete того же ключа. Двойной charge (callback +
reconciliation) — callback единственное место charge, C4 применяет только новые
ключи.

---

## C7. Снять оба guard'а `cost_not_ready` и подключить aggregate-гейт

**Status:** [x] done

**Type:** `exploratory`

**Трассировка:** A4, A5, A6, A8 (предусловие), S6, §7.5, §11.5 п.3–5;
M1/M2/M3/M4/M5 (§0.0), §1.3 I11/I12/I13, §1.4 п.4–8.

**Files:** `src/v2/card-stack.ts`, `src/v2/team.ts`,
`src/__tests__/v2/card-stack.test.ts`, `src/__tests__/v2/team.test.ts`,
`src/__tests__/v2/cli-team.test.ts`.

**Зачем? (Goal)** Пока `runCardStack` возвращает `cost_not_ready` при любом
`maxCost`, а `runCodingTeam` отказывает active stack + `maxCost`, живой
mini-stack под cap невозможен. Снять оба guard'а можно только вместе с
aggregate-гейтом, который видит `workCost + leadCost + knownness` и вызывается
**перед каждой** из восьми сессий (K1). Иначе карточка обойдёт cap своими же
сессиями.

**Что?**

- **`card-stack.ts`:** удалить guard
  `if (options.maxCost !== undefined) return result("failed", card,
  "cost_not_ready")`; `maxCost` остаётся входом для `clampBudget`; комментарий
  обновить: cap обеспечивается preflight/reconciliation/`beforeSession`.
- **`team.ts`:** удалить `TeamError("cost_not_ready", ...)` для active stack.
  Flow guard «stack disabled without cardStack» сохраняется.
- **Aggregate-гейт в `beforeSession` (wiring K1/m2).** Team-closure в
  `beforeSession` теперь:
  1. добирает ещё не применённые complete-ключи той же атомарной записью
     (`applyCardLedger`, C4) — идемпотентно;
  2. считает `spent = workCost + leadCost`,
     `costKnown = recomputedCardKnown && persistedAgentUsageKnown &&
     leadCostKnown && unresolvedPending == 0` (Major 3: пересчёт card-ledger не
     должен «лечить» unknown от `flow=session`, поэтому non-card knownness
     берётся из persisted `agentUsage`);
  3. отказывает, если `spent >= maxCost` или (`maxCost` задан и
     `costKnown=false`), затем применяет per-agent бюджет (C6);
  4. отказ → synthetic denied **до** reserve и `executor.run`, pending не
     создаётся, `costCapped=true` в `team.json`, сессия не открывается.
  Гейт видит живое состояние team-runner через замыкание; `card-stack` не
  хранит копию cap и не пишет `team.json` (§1.2).
- **`beforeSession` обязателен при `maxCost` (Minor 5).** Тип остаётся
  `beforeSession?` вне cap-режима, но при `maxCost !== undefined` отсутствие
  hook — `invalid_input`, а не fail-open:
  - `runCardStack` проверяет это на входе, **до** reserve, первого
    `executor.run` и любого claim;
  - team-путь проверяет до claim (loop/attach), а не только при первой сессии;
  - без `maxCost` hook остаётся no-op/optional — поведение C2 не меняется.
- **Стоимость результата.** `runStackTask` возвращает `cost: result.cost ?? 0`,
  `costKnown: result.costKnown ?? false` после `runCardStack`; recovery без
  сессии — по ledger (C3). Loop для stack **не** добавляет `result.cost` к
  `workCost` (delta уже применена reconciliation), но распространяет
  `costKnown=false`; для `flow=session` — как раньше.
- **Fail-closed стоимости (m1/M5).** Если новая complete-запись не подтверждена
  `appliedUsageKeys` к границе задачи, это `invalid_checkpoint`/`blocked` до
  следующей сессии, а не тихое исключение `result.cost`. `onUsageRecorded`
  обязателен на stack-пути; ошибка записи `team.json` — стоп до следующей
  сессии (C4/m1).

**Как?**

1. Снять оба guard'а; прогнать существующие stack-тесты и увидеть ожидаемые
   падения старых assertions.
2. Подключить aggregate-гейт в `beforeSession` поверх per-agent проверки C6;
   сделать hook обязательным при `maxCost` и проверить это до reserve/claim.
3. Подключить `result.cost`/`costKnown`; проверить `maxCost=0` и повторный
   `--resume` (prior не удваивается).
4. Заменить/переименовать тесты, фиксировавшие отказ; прогнать `grep`.
5. End-to-end K1/M1/M2/M3/M5 через `runCodingTeam` с fake executor.

**Зависимости:** C2–C6 (иначе снятие открыло бы трату без cap/preflight;
§1.10).

**Как проверить?**

```bash
node --import tsx --test src/__tests__/v2/card-stack.test.ts
node --import tsx --test src/__tests__/v2/team.test.ts
node --import tsx --test src/__tests__/v2/cli-team.test.ts
npm run typecheck
grep -rn "cost_not_ready" src/v2   # пусто
```

Тесты (end-to-end через `runCodingTeam`, fake executor):
`does not refuse --max-cost for a stack card once reconciliation is wired`;
`stops the next session when the aggregate cap is reached` (K1: первая сессия
доводит `workCost + leadCost` до cap; вторая не вызывается;
`summary.costCapped=true`; `costKnown` не врёт);
`prior $0.3 at cap $0.5 allows the session` (M1);
`prior $0.6 at cap $0.5 stops before claim` (M1);
`resume does not double an applied prior` (M1);
`allows the next session after a pending key completes known` (M2);
`resume recomputes costKnown=true after a known complete` (M3);
`keeps a genuine unknown costKnown=false after resume` (M3);
`keeps the run unknown after a session-task unknown across resume` (Major 3:
mixed run — stack-карточка с known complete + session-задача с
`costKnown=false`; после `--resume` `summary.costKnown` остаётся `false`, cap
блокирует новую сессию, пересчёт card-ledger не даёт `true`);
`fails before the first executor.run when --max-cost has no beforeSession hook`
(Minor 5: `runCardStack` с `maxCost` без hook → `invalid_input`, счётчик
`executor.run` = 0, reserve/pending не созданы);
`session task plus stack prior >= cap calls no executor` (M5: executor не вызван
ни для одной задачи, board status не изменён, worktree/`card.json` не созданы);
`never turns an unknown stack cost into zero`;
`reports the reconciled stack cost in TaskRunResult`;
`keeps the flow guard when the stack runtime is absent`;
`starts no work at maxCost=0`;
`does not open the next session when team.json cannot be written` (m1).

**Definition of Done:** `grep -rn "cost_not_ready" src/v2` пуст; оба guard'а
сняты; `beforeSession` вызывается на каждом из восьми call-site и видит
агрегат; при `maxCost` hook обязателен и проверяется до claim/reserve (без него
`invalid_input`, `executor.run` не вызван); вторая сессия при достигнутом cap
не стартует; prior входит ровно один раз; `costKnown` считается как
`recomputedCardKnown && persistedAgentUsageKnown && leadCostKnown &&
unresolvedPending == 0`, поэтому known complete → true, genuine unknown и
session-unknown → false и переживают resume; M5 не вызывает executor и не
мутирует board/worktree/card; stack-результат несёт новую стоимость/knownness;
`npm run typecheck` — 0. После C7 живой stack-путь **не может** стартовать
платную сессию без aggregate cap/preflight.

**Деградация/откат:** если cost-путь нестабилен, вернуть CLI-гейт (C8) и/или
`cost_not_ready`; card ledger и 2c-reader остаются. Откат не удаляет
`appliedUsageKeys`/reconciliation (они durable).

**Риски:** снятие guard'а до C4/C5 откроет трату без cap — порядок обязателен.
Двойной счёт stack cost — закрывается loop-правилом «reconciliation уже
применила delta» и тестом `session task plus stack prior >= cap`. Потеря
`result.cost` при сбое callback — закрывается fail-closed m1/M5.
**False-known от session-трат (Major 3):** пересчёт card-ledger мог бы дать
`costKnown=true` поверх session-unknown — закрывается формулой с
`persistedAgentUsageKnown` и тестом
`keeps the run unknown after a session-task unknown across resume`.
**Fail-open hook (Minor 5):** `maxCost` без `beforeSession` обошёл бы aggregate
гейт — закрывается проверкой до claim и тестом
`fails before the first executor.run when --max-cost has no beforeSession hook`.

---

## C8. Включить live-CLI `flow=stack|stack_strict` и передать stack runtime

**Status:** [x] done

**Type:** `exploratory`

**Трассировка:** A8, S6, §3.2 (2c), §7.4/§7.5/§7.6, §11.1 (2c).

**Files:** `src/v2/cli.ts`, `src/v2/team.ts`,
`src/__tests__/v2/cli-board.test.ts`,
`src/__tests__/v2/cli-team.test.ts`,
`src/__tests__/v2/team.test.ts`.

**Зачем? (Goal)** Даже после cost-гейта live CLI отклоняет `--board-flow stack` и
`set-flow`, а `--team-run` не получает `cardStack`, поэтому stack-карточка
доходит до `flow=stack disabled in this build`. Нужно снять только CLI-запрет
и собрать runtime, не добавляя новых флагов/команд.

**Что?**

- `cli.ts` `parseArgs`:
  - убрать блок `if (options.boardFlow !== "session") throw ... "not enabled
    until phase 2c"`;
  - сохранить enum-валидацию `session|stack|stack_strict`; значение вне
    enum — `invalid_input`/exit 1.
- `add`/`set-flow` передают flow в `Board` как раньше; Q3 (`backlog`,
  `stack_run=NULL`, без `card.json`) не ослабляется; `probeTask`/`readCard`
  остаются.
- Общий helper `selectedStackTasks(board, teamId, taskIds)` в `team.ts`:
  - возвращает выбранный набор (`options.taskIds`, иначе `selectReadyTasks`),
    отфильтрованный до `flow=stack|stack_strict` и не `done`/`cancelled`;
  - один и тот же helper используют CLI (`runTeamCommand`) и
    `runCodingTeam`/active-stack guard; второй копии выборки нет;
  - runtime строится и active-stack guard срабатывает **только** по этому
    набору; невыбранная stack-карточка в команде не требует ролей/registry.
- `--team-run` (`runTeamCommand`):
  - `const stackTasks = selectedStackTasks(board, teamId, options.taskIds)`;
    `stackTasks.length === 0` → `cardStack` undefined, runtime не строится;
  - `const registry = loadRegistry(projectDir)`;
    `const policies = agentPolicies(registry)`;
  - `const stackAgents = resolveStackAgents(agents.map((a) => ({ name: a.id,
    model: a.model })), registry)`;
  - `const stackModelFor = (step) => resolveStepModel({ step, explicitModel:
    options.modelExplicit ? options.model : undefined, stepModels:
    config.stepModels, profile: config.modelProfile ?? DEFAULT_MODEL_PROFILE,
    registry, fallback: options.model })` — **тот же**
    резолвер, что preflight C6 (порядок `explicitModel` → `stepModels` →
    `step.model` → `profile` → registry → `fallback`, как у `--pipeline stack`);
    inline-цепочка `step.model ?? agents.find(...)?.model ?? options.model`
    удаляется;
  - `const stackExecutor = new SessionExecutor(client, {
    model: options.model, modelFor: stackModelFor, policy,
    workspaceFor: policies.workspaceFor,
    onLog: (line) => log(`team: ${line}`) })`;
  - передать `cardStack: { agents: stackAgents, executor: stackExecutor,
    modelFor: stackModelFor }` в `runCodingTeam`; один и тот же `modelFor`
    используется preflight'ом, executor'ом и ledger-записью
    (`card.json.usage[].model`), чтобы модели не разъехались;
  - ошибки `resolveStackAgents`/preflight → понятная ошибка до claim/сессии (не
    новый exit-код).
- `--team-run` на stack-карточке больше не даёт `invalid_input`/
  `cost_not_ready`; `--max-cost` идёт через preflight C6/C7.
- `flow=session` не получает `stack_run`/`card.json`; `cardStack` undefined,
  если stack-задач нет.
- Новых CLI-команд/флагов/exit-кодов нет; `--board`/`--board-graph` не
  меняются.

**Как?**

1. Снять CLI-запрет; тесты add/set-flow.
2. Собрать runtime в `runTeamCommand` по `selectedStackTasks`, передать в
   `runCodingTeam`.
3. Проверить: stack-карточка доходит до mini-stack (fake executor/team seam),
   session-путь не меняется; смешанная команда с `--team-tasks <session-id>`
   проходит без stack-ролей; выбранная stack-карточка без ролей — ошибка до
   claim.
4. Проверить `--max-cost`+stack: preflight, не `cost_not_ready`.

**Зависимости:** C7 (cost-гейт A1–A7 зелёный).

**Как проверить?**

```bash
node --import tsx --test src/__tests__/v2/cli-board.test.ts
node --import tsx --test src/__tests__/v2/cli-team.test.ts
node --import tsx --test src/__tests__/v2/team.test.ts
npm run typecheck
```

Тесты: `accepts --board-flow stack and stack_strict on add`;
`accepts set-flow to stack from backlog only`;
`rejects an unknown flow with exit 1`;
`passes the stack runtime to --team-run`;
`keeps flow=session without cardStack`;
`runs a session-only selection without stack roles` (Major 2: команда содержит
session-карточку и невыбранную stack-карточку в `backlog`/`awaiting_spec`;
`--team-tasks <session-id>`, роли/registry отсутствуют → session-run проходит,
runtime не строится, guard не срабатывает; parity с 2b); 
`fails before claim for a selected stack card without roles` (Major 2: та же
команда, но `--team-tasks <stack-id>` → понятная ошибка до claim, без
worktree/`card.json`/сессии);
`does not report cost_not_ready or invalid_input for a stack team run`;
`runs the stack preflight with --max-cost`.

**Definition of Done:** add/set-flow принимают stack/stack_strict по Q3;
`--team-run` получает runtime; stack-карточка не падает `disabled`/
`cost_not_ready`; runtime/guard считаются по `selectedStackTasks`, поэтому
`flow=session` в смешанной команде не зависит от невыбранной stack-карточки;
выбранная stack-карточка без ролей — ошибка до claim; `stackModelFor` — единый
`resolveStepModel`, и он же в executor/preflight/`cardStack.modelFor`;
session-путь не меняется; новых CLI-элементов нет; `npm run typecheck` — 0.

**Деградация/откат:** откат live = вернуть CLI-запрет и перестать передавать
`cardStack`; существующие stack-карточки останавливаются до claim/сессии с
понятной ошибкой; `stack_run`/card/ledger/board сохраняются; runtime kill
switch не добавляется (OQ6).

**Риски:** построение stack runtime по всей команде сломает `flow=session` при
отсутствии ролей — закрывается `selectedStackTasks` и тестами
`runs a session-only selection without stack roles` /
`fails before claim for a selected stack card without roles`. Неверный
executor/modelFor испортит ledger — закрывается единым `stackModelFor` на базе
`resolveStepModel` и team/card-stack тестами
`records the executor model in the ledger` (C6).

---

## C9. Docs delta: C16, README, CLI help

**Status:** [x] done

**Type:** `exploratory`

**Трассировка:** A9, S7, §11.6 (2c), §3.5 «Не входит в 2b (2c)»; m3 (§0.0).

**Files:** `SYSTEM_INVARIANTS.md`, `src/v2/README.md`, `src/v2/cli.ts`
(только текст help).

**Зачем? (Goal)** После включения flow документация не должна утверждать, что
reconciliation/per-agent budget/live flow «остаются 2c и выключены», а C16
обязан описать фактическую cost-модель. Живого доказательства на момент C9 ещё
нет: C10 идёт после C9, поэтому docs **не** заявляют live proof, а ставят
заглушку `live evidence: planned (C10)` (m3).

**Что?**

- `SYSTEM_INVARIANTS.md` C16 (424–482):
  - заголовок/вводная — phase 2c (2b-правила сохраняются как действующие);
  - заменить 2b-правило о «каждый stack result `costKnown=false` и `--max-cost`
    отказ» на 2c-правило: ledger pending/complete, exactly-once
    `appliedUsageKeys`, агрегатный cap, unknown≠0;
  - добавить правила: `card.json.usage` pending/complete (pending без
    `sessionId`, complete с ним, ключ уникален, один переход), optional
    `appliedUsageKeys` (отсутствие = [], битое = `invalid_checkpoint`),
    per-agent budget mini-stack, cost-preflight ролей/effective implementer до
    claim, `$0.5` — порог остановки (не жёсткий потолок), live CLI включён,
    откат — только CLI-гейт + остановка runtime;
  - обновить строку «Cost preflight and per-agent budget are not part of 2b»:
    пометить, что 2c их добавляет; не оставлять утверждений, что 2c не
    реализован;
  - в конце — **строка-заглушка** `live evidence: planned (C10)` без ссылки на
    конкретные `.context/*` как на уже существующее доказательство. C10 после
    smoke заменяет её фактической ссылкой и суммой.
- `src/v2/README.md`:
  - раздел «Доска задач»: `--board-flow` принимает `session|stack|stack_strict`;
    Q3 не изменился;
  - раздел «Stack-карточки»: убрать «cost reconciliation и live-CLI — 2c»;
    описать pending/complete ledger, `appliedUsageKeys`, per-agent budget,
    aggregate cap, live flow;
  - «Стоимость»: заменить 2b-абзац на 2c: stack-result несёт новую стоимость,
    cap видит прошлый ledger, unknown не `$0`, `--max-cost` работает как порог
    остановки (возможен перелёт одной сессии);
  - «Ограничения текущего среза»: убрать «2c выключены»; оставить реальные
    ограничения (недетерминизм плана, отсутствие DAG и т.п.);
  - `q5`-абзац: cost-preflight/per-agent budget теперь часть 2c, а не «2c».
- `src/v2/cli.ts` help: `--board-flow ... session, stack or stack_strict` без
  «phase 2c»; одна строка про stack cost/порог остановки.
- Текст docs описывает **поведение**, но не заявляет, что live smoke уже
  прошёл; единственное упоминание live — заглушка `planned (C10)`.
- Не менять код поведения; только текст/справка.

**Как?**

1. Сначала C16: заменить устаревшее правило и note; добавить строку-заглушку
   `live evidence: planned (C10)`; grep по ключевым словам.
2. Затем README-разделы; сверить с фактическим кодом C1–C8.
3. Help — только строка enum и пояснение.
4. Прогнать grep, что старых обещаний и live-proof-заявлений нет.

**Зависимости:** C8 (docs описывают уже включённый flow).

**Как проверить?**

```bash
grep -n "C16" -A 100 SYSTEM_INVARIANTS.md
grep -n "live evidence: planned (C10)" SYSTEM_INVARIANTS.md
grep -n "appliedUsageKeys\|pending\|per-agent\|stack_strict\|max-cost" src/v2/README.md
grep -n "board-flow" src/v2/cli.ts
! grep -rn "cost_not_ready\|остаются 2c\|сейчас выключены\|not enabled until phase 2c" SYSTEM_INVARIANTS.md src/v2/README.md src/v2/cli.ts
npm run typecheck
```

Тесты не нужны; A9 — grep/ревью. Проверить, что C16 содержит flow/`stack_run`,
`card-checkpoint`, hash guard, resume matrix, cost reconciliation,
`appliedUsageKeys`, per-agent budget, live flow, external merge/accept; содержит
заглушку `live evidence: planned (C10)`; не содержит утверждений, что 2c не
реализован, и не выдаёт live evidence за уже полученное.

**Definition of Done:** C16 описывает 2c и содержит строку
`live evidence: planned (C10)` вместо ссылки на несуществующее evidence;
README/help не обещают выключенный 2c и не заявляют live proof; старые фразы
`cost_not_ready`/«2c» удалены; `npm run typecheck` — 0; A9 готов.

**Деградация/откат:** откат docs — вернуть прежний текст вместе с откатом
live-гейта; код ledger/reconciliation при этом остаётся. Docs не должны
опережать код: C9 идёт после C8; live proof добавляет только C10.

**Риски:** docs drift (описать не то, что в коде); закрывается сверкой с C1–C8
и grep. C16 может стать слишком длинным; сохранять структуру правил
Rule/Why/Check. Заглушка может остаться после C10 — закрывается пунктом C10,
который обязан её заменить.

---

## C9b. Claim-holder `assignee` — bookkeeping на `spec-ready`/resume

**Status:** [x] done

**Type:** `exploratory`

**Трассировка:** A10, S6/§7.6, §8.3 п.8; SPEC §5 Amd 2026-12-09.

**Files:** `src/v2/team.ts` (actor-aware escape в `assertStackAvailability`
и/или общий резолвер worker-`assignee` рядом с `resolveTaskAgent`),
`src/v2/board.ts` (только если bookkeeping-`assignee` можно убрать, не стирая
явный worker-`assignee`), `src/__tests__/v2/team.test.ts`,
`src/__tests__/v2/board.test.ts`.

**Зачем? (Goal)** Live smoke C10 2026-12-09 показал: `board.claim()` пишет
claim-holder (team lead/actor, в smoke — `main`) в `assignee`; `markSpecReady`
чистит `claim_token`/`lease`, но `assignee` оставляет. Stack-preflight
`assertStackAvailability` отвергает непустой `assignee`, которого нет среди
live-агентов (`invalid_input: ... assigned to unknown agent "main"`), хотя в
session-пути уже есть escape `assignee === actor → fallback`
(`resolveTaskAgent`). Из-за этого карточка 2 не проходит
`awaiting_spec`→`spec-ready`→`resume`, а A10 без этого пути не закрывается.
Код C10 не меняется; фикс делается здесь и только в границах SPEC §8.3 п.8.

**Что?**

- `assignee` — поле доски; значение, записанное `Board.claim` за team
  lead/actor, считается bookkeeping, а не worker-override (SPEC §8.3 п.8).
- **Предпочтительный вариант (`team.ts`).** Нормализовать worker-`assignee`
  в одном месте: непустой `assignee`, равный `options.actor`, — это fallback,
  а не ошибка; для `routeAgent`, `localSelectable` и проверки против
  `knownAgents` используется только worker-значение. Non-actor неизвестный
  `assignee` по-прежнему `invalid_input`, живой worker-`assignee` по-прежнему
  маршрутизирует implementer.
- **Board-вариант (только если безопасен).** `markSpecReady` не оставляет
  bookkeeping-`assignee`, но лишь когда значение можно отличить от явного
  worker-`assignee`. Слепо чистить `assignee` нельзя: это уничтожит явный
  worker-override Q5; при сомнении board не трогается, работает team-escape.
- Worker определяется явным `assignee`/`model` карточки (Q5) или fallback
  профиля; `task.model`/`modelExplicit` не меняются. Явный worker-`assignee`
  не ослабляется и не подменяется fallback.
- Семантика `awaiting_spec`/`spec-ready`, `flow=session`, gate/merge/accept,
  схема `board.db` и прочие residual не меняются.

**Как?**

1. Воспроизвести дефект тестом: stack-карточка с `assignee =` team lead
   (claim-holder) проходит `spec-ready` и resume; сейчас — `unknown_agent`/
   `invalid_input` до claim.
2. Вынести нормализацию worker-`assignee` в один helper (рядом с
   `resolveTaskAgent`/`taskSettings`) и применить в `assertStackAvailability`;
   не дублировать escape в нескольких call-site.
3. Если правится board — очищать только bookkeeping-значение, не стирая
   явный worker-`assignee`; `attempt`/`result`/events не меняются.
4. Проверить оба направления: explicit worker-`assignee` (живой агент) всё
   ещё выбирает implementer и проходит preflight по своей модели; неизвестный
   non-actor `assignee` всё ещё ошибка.

**Зависимости:** C8 (live CLI; без него resume-путь не запускается) и C9
(docs delta уже в дереве; C9b не переписывает docs, только поведение).
Разблокирует C10.

**Как проверить?**

```bash
node --import tsx --test src/__tests__/v2/team.test.ts src/__tests__/v2/board.test.ts
npm run typecheck
```

Тесты: `resumes a stack card after spec-ready when the claim-holder assignee is
the team lead` (без `unknown_agent`/`invalid_input`, resume доходит до
implementing); `still honors an explicit worker assignee on resume` (явный
живой worker-`assignee` маршрутизирует implementer, preflight берёт его
модель); при правке board — `spec-ready does not leave a bookkeeping assignee
that blocks resume`.

**Definition of Done:** resume stack-карточки после `spec-ready` не падает
`unknown_agent`/`invalid_input` из-за claim-holder `assignee`; worker
по-прежнему определяется явным `assignee`/`model` карточки (Q5) или fallback
профиля; явный worker-`assignee` не ослаблен (неизвестный non-actor — ошибка,
живой worker — маршрутизация); `awaiting_spec`/`spec-ready`, `flow=session`,
gate/merge/accept и схема доски не изменены; `npm run typecheck` — 0.

**Деградация/откат:** откат — вернуть прежнюю проверку `assignee`; тогда A10
снова не проходит на resume после `spec-ready`, и 2c не закрывается. Данные
доски не мигрируют: `assignee` остаётся как есть, fallback не персистится.

**Риски:** слишком широкий escape (игнорировать любой неизвестный `assignee`)
ослабит Q5 — закрывается тестом `still honors an explicit worker assignee on
resume` и сохранением ошибки для неизвестного non-actor. Board-очистка может
стереть явный worker-`assignee` — поэтому либо team-escape, либо очистка
только доказуемо bookkeeping-значения. Забытый второй call-site оставит дефект
на resume — закрывается одним helper'ом и grep по проверке `assignee`.

---

## C10. Финальный гейт 2c + live smoke + evidence

**Status:** [x] done

**Type:** `exploratory`

**Трассировка:** A1–A13, S7, §7.6, §10.1, §11.6 (2c), OQ1–OQ7;
K2/M6/M7/m4 (§0.0).

**Files:** `.context/code-verification-report-board-phase2c.md` (новый),
`.context/live-smoke-phase2c.log` (новый, redacted),
`SYSTEM_INVARIANTS.md` (только замена строки `live evidence: planned (C10)` на
фактическую после smoke). Код в этой карточке не меняется: упавшая проверка
возвращает работу в owning-карточку C1–C9 или C9b.

**Зачем? (Goal)** 2c закрывается только полным зелёным гейтом и живым прогоном;
explicit deferral не принимается (OQ5). Нужно доказать A1–A13 командами,
запустить runnable smoke (M6/M7), записать evidence без секретов, фактическую
сумму и per-session cost (K2), а также фактический HEAD/status/diff, а не только
baseline (m4).

### 10.1. Pre-live статический гейт (без денег)

До любого live-вызова:

```bash
npm run typecheck
npm test
git diff --check
node --import tsx --test \
  src/__tests__/v2/{team,card-stack,cli-board,cli-team,card-checkpoint,card-lock,board}.test.ts
node --import tsx --test \
  src/__tests__/v2/{pricing,registry}.test.ts
```

Проверить A1–A7 по именам тестов из C1–C7 (включая end-to-end K1/M1/M2/M3/M5);
A11/A12/A13 — полным/точечным набором. Если что-то красное — остановиться,
вернуть в owning-карточку, не запускать live.

**Grep-инварианты Rework 2** (все обязаны совпасть; пустой вывод у первого —
ожидаемое):

```bash
grep -rn "agentModels\[roleAgent\]" src/v2/team.ts src/v2/card-stack.ts  # пусто: inline-резолвера роли нет
grep -rn "resolveStepModel" src/v2/team.ts src/v2/cli.ts \
  src/v2/card-stack.ts                       # есть: единый резолвер
grep -rn "modelFor" src/v2/card-stack.ts     # есть: обязательный cardStack.modelFor
grep -rn "selectedStackTasks" src/v2         # есть: общий helper CLI и team
grep -rn "persistedAgentUsageKnown\|recomputedCardKnown" src/v2  # есть: формула
grep -rn "beforeSession" src/v2/card-stack.ts | grep -i maxCost  # есть: обязателен
```

Дополнительно: тест `fails before the first executor.run when --max-cost has no
beforeSession hook` (C7) зелёный — grep подтверждает наличие проверки, тест —
её поведение.

### 10.2. Явное подтверждение пользователя

Единственная точка пользователя: запросить в чате **явный текстовый `ok`** на
live smoke с бюджетом **$0.5 (порог остановки)** и scratch-репозиторием в
`/tmp/opencode`. Без `ok` live не запускается; C10 остаётся незакрытым. Нового
CLI-флага нет (OQ2).

### 10.3. Live smoke: один run, две карточки, общий порог

Полигон — отдельный scratch git-репозиторий, не рабочее дерево deus; в deus
ничего не мержится. Все команды deus запускаются **из корня deus** с
`--cwd "$SMOKE"`, поэтому `tsx` резолвится из `deus/node_modules`, а проект —
scratch (M6).

```bash
set -euo pipefail
DEUS_ROOT=/mnt/disk-e/vibecoding/Project-Systems/deus
DEUS="$DEUS_ROOT/src/v2/cli.ts"
SMOKE=/tmp/opencode/deus-phase2c-smoke-$(date +%Y%m%d-%H%M%S)
deus() { ( cd "$DEUS_ROOT" && node --import tsx "$DEUS" --cwd "$SMOKE" "$@" ); }

mkdir -p "$SMOKE"
git -C "$SMOKE" init -q -b main
git -C "$SMOKE" config user.email "smoke@example.invalid"
git -C "$SMOKE" config user.name "deus smoke"

# deus.json — object name→command (не массив); иначе config.ts: parseChecks
# отвергнет файл. Фаза 1 гейтит только README.md, чтобы card 1 не зависела от
# NOTES.md (M7).
cat > "$SMOKE/deus.json" <<'JSON'
{
  "checks": {
    "readme": "test -f README.md"
  }
}
JSON
git -C "$SMOKE" add deus.json
git -C "$SMOKE" commit -qm "smoke: init"

# Preflight до платных команд: help и read-only board.
deus --help >/dev/null
deus --board

deus --team-add --team-name smoke --team-goal "phase 2c live smoke" --team-lead main

ID1=$(deus --board-task add --board-team smoke --board-title "card1" \
  --board-goal "создай README.md с одной строкой; вопросов не задавай, разумные допущения допустимы" \
  --board-done-when "README.md exists" --board-flow stack | sed -n 's/^task: //p')
ID2=$(deus --board-task add --board-team smoke --board-title "card2" \
  --board-goal "создай NOTES.md; сначала задай вопросы" \
  --board-done-when "NOTES.md exists" --board-flow stack_strict | sed -n 's/^task: //p')
test -n "$ID1" && test -n "$ID2"
deus --board

# 1) card1 в новом run. RUN_ID — из финальной строки team: (run=run-…).
set +e
OUT1=$(deus --team-run --team-name smoke --team-tasks "$ID1" \
  --team-parallel 1 --max-cost 0.5)
RC1=$?
set -e
printf '%s\n' "$OUT1"
test "$RC1" -eq 0
RUN_ID=$(printf '%s\n' "$OUT1" | sed -n 's/.*run=\(run-[0-9A-Za-z]*\).*/\1/p' | tail -1)
test -n "$RUN_ID"
git -C "$SMOKE" log --oneline -n 3

# Фаза 2: после card 1 README.md уже в main; добавляем проверку NOTES.md для
# card 2. Каждый --team-run/--resume перечитывает deus.json, поэтому двухфазный
# конфиг детерминирован и не требует per-card скрипта.
cat > "$SMOKE/deus.json" <<'JSON'
{
  "checks": {
    "readme": "test -f README.md",
    "notes": "test -f NOTES.md"
  }
}
JSON
git -C "$SMOKE" add deus.json
git -C "$SMOKE" commit -qm "smoke: phase 2 checks"

# 2) card2 в том же run: discover → awaiting_spec. Exit 2 — «работа осталась»,
#    а не сбой: не прерывать скрипт.
set +e
deus --team-run --team-name smoke --resume "$RUN_ID" --team-tasks "$ID2" \
  --team-parallel 1 --max-cost 0.5
RC_SPEC=$?
set -e
test "$RC_SPEC" -eq 2

# 3) spec-ready и resume того же run.
deus --board-task spec-ready --board-id "$ID2"
set +e
deus --team-run --team-name smoke --resume "$RUN_ID" --team-tasks "$ID2" \
  --team-parallel 1 --max-cost 0.5
RC_FINAL=$?
set -e
printf 'final exit: %s\n' "$RC_FINAL"
```

Требования к прогону:

- card 1 проходит auto-approval → implementing → verifying → closing →
  внешний merge/accept → `done`;
- card 2 проходит `awaiting_spec` → `spec-ready` → resume → implementing →
  verifying → closing → внешний merge/accept → `done`;
- **$0.5 — порог остановки, не жёсткий потолок (K2):** новая платная сессия не
  стартует при известной трате ≥ `$0.5`; фактическая сумма может превысить
  порог не более чем на одну сессию. Evidence фиксирует фактическую сумму
  (known/unknown), стоимость **каждой** сессии и возможный перелёт одной сессии;
  обещания `≤ $0.5` нет;
- cost-stop (exit 1) — честный результат, но тогда smoke не завершён и 2c не
  закрыт; неизвестная цена модели — отказ до сессии;
- никаких токенов/env/сырых payload в логе; команды и `jq`-выборки только.

**Детерминированная проверка deliverable (M7).** После прогона, на итоговой
merged-ветке:

```bash
git -C "$SMOKE" rev-parse --abbrev-ref HEAD          # main
git -C "$SMOKE" status --porcelain                   # пусто
test -f "$SMOKE/README.md"
test -f "$SMOKE/NOTES.md"
git -C "$SMOKE" log --oneline -n 5
```

Обе проверки обязаны пройти: card 1 не блокировалась `notes`, card 2 гейтилась
`readme`+`notes`; итоговые файлы присутствуют на `main`.

### 10.4. Evidence

`verifier` пишет:

- `.context/live-smoke-phase2c.log` — redacted команды/фазы/`jq`-выборки; без
  `--board-token`, env, payload сессий; redaction-проход перед сохранением;
- раздел в `.context/code-verification-report-board-phase2c.md`: дата;
  **фактический** `git rev-parse HEAD`, `git status --porcelain` и sha256
  рабочего diff deus (m4), baseline `352ad5c` — отдельно; board ids, `flow`,
  `stack_run`, команды, фазы, session id/модели, `card.json.usage`,
  `summary.cost`/`costKnown`/`leadCost`/`leadCostKnown`, `agentUsage`,
  `appliedUsageKeys`, фактическая сумма и стоимость каждой сессии, возможный
  перелёт одной сессии, финальный board status, merge/accept evidence,
  `README.md`/`NOTES.md` на merged-ветке;
- **model parity (Rework 2, Major 1):** модель, которую выбрал preflight,
  переданная в `executor.run` и записанная в `card.json.usage[].model` — три
  значения совпадают; evidence приводит их рядом (из `jq` и лога, без payload);
- **mixed resume (Rework 2, Major 3/2):** evidence фиксирует прогон с
  session-задачей `costKnown=false` + stack-карточкой и `--resume`:
  `summary.costKnown` остаётся `false`, cap не открывает новую сессию. В live
  smoke это поле берётся из e2e-теста C7
  `keeps the run unknown after a session-task unknown across resume` (с явной
  пометкой «test evidence, не live»), потому что live-полигон состоит из двух
  stack-карточек.

Фиксация рабочего состояния deus (m4) выполняется **до** записи отчёта:

```bash
git -C "$DEUS_ROOT" rev-parse HEAD
git -C "$DEUS_ROOT" status --porcelain
{ git -C "$DEUS_ROOT" diff; git -C "$DEUS_ROOT" diff --cached; } | sha256sum
```

Обязательные `jq`-проверки:

```bash
jq '{cost: .summary.cost, costKnown: .summary.costKnown,
     leadCost: .summary.leadCost, leadCostKnown: .summary.leadCostKnown,
     applied: .summary.appliedUsageKeys, agentUsage: .agentUsage}' \
  "$SMOKE"/.deus/runs/"$RUN_ID"/team.json
jq '{phase, status, usage}' \
  "$SMOKE"/.deus/runs/"$RUN_ID"/"$ID1"/card.json
jq '{phase, status, usage}' \
  "$SMOKE"/.deus/runs/"$RUN_ID"/"$ID2"/card.json
jq '[.usage[] | select(.state == "complete") | {cost, costKnown}]' \
  "$SMOKE"/.deus/runs/"$RUN_ID"/"$ID1"/card.json
```

Проверить: оба `done`; `appliedUsageKeys` содержит все complete-ключи ровно
один раз; pending не применён; `summary.cost` — известная сумма, unknown не
подставлен нулём; `costKnown` соответствует ledger; `leadCost` отдельно и не
входит в ledger карточки; фактическая сумма и per-session cost записаны; если
сумма > `$0.5`, зафиксирован перелёт не более одной сессии и smoke не
объявляется failed только из-за этого (но 2c закрывается только при обоих
`done`).

### 10.5. Финальный чеклист A1–A13

- [ ] A1 pending→complete на всех восьми call-site; team delta+key — C1/C2/C3
      (`reserves a pending usage key...`, `covers all eight...`).
- [ ] A2 card→team crash, exactly once + fail-closed — C4/C7
      (`applies ... exactly once`, `does not open the next session when
      team.json cannot be written`).
- [ ] A3 team→resume без удвоения — C4 `does not re-apply ...`.
- [ ] A4 прошлый ledger + cap — C5 seam + C7 end-to-end
      (`stops the next session when the aggregate cap is reached`,
      `prior $0.3 at cap $0.5 allows`, `prior $0.6 ... stops`).
- [ ] A5 unknown/pending/known-zero/resume — C3/C5/C7
      (`reports unknown...`, `never turns an unknown stack cost into zero`,
      `resume recomputes costKnown=true`, `keeps a genuine unknown...`,
      `keeps a session-task unknown separate from card knownness`,
      `keeps the run unknown after a session-task unknown across resume`).
- [ ] A6 per-agent budget/preflight/auto-lead — C6 unit/seam
      (`preflights every stack role and the effective implementer before claim`,
      `preflights a role model from the profile or stepModels`,
      `fails before claim when a role model has unknown price`,
      `records the executor model in the ledger`, M2-набор).
- [ ] A7 совместимость `team.json` — C4 legacy/malformed.
- [ ] A8 live CLI stack/stack_strict — C8 cli-board/cli-team
      (`runs a session-only selection without stack roles`,
      `fails before claim for a selected stack card without roles`,
      `passes the stack runtime to --team-run`).
- [ ] A9 C16/README/help + заглушка `live evidence: planned (C10)` — C9 grep.
- [ ] A10 live smoke двух карточек, $0.5 — порог остановки, без deferral —
      §10.3/§10.4; model parity (preflight/executor/ledger) и mixed-resume
      evidence записаны (последнее — из теста, с пометкой).
- [ ] A11 typecheck/test/diff-check, без платных вызовов в unit — §10.1.
- [ ] A12 2b regression targeted — §10.1, `card-lock` `bothWin=0`/`torn=0`.
- [ ] A13 board v7 — `board.test.ts` migration/reopen, `PRAGMA user_version=7`,
      `git diff` не добавляет колонок/индексов.

**Как?**

1. Прогнать §10.1; записать результаты.
2. Запросить `ok`; без него остановиться.
3. Создать scratch-репозиторий и `deus.json` heredoc'ом; выполнить §10.3;
   сохранить runId/ids, фактическую сумму и per-session cost.
4. Собрать `jq`-evidence, redacted log, отчёт; зафиксировать
   HEAD/status/diff-hash; проверить секреты.
5. Заполнить A1–A13; заменить `live evidence: planned (C10)` фактической
   строкой; если live не удался — честно записать cost-stop/interrupted, не
   закрывать 2c, вернуть работу в owning-карточку.

**Зависимости:** C1–C9 и C9b; live-запуск — только после зелёных A1–A7 и явного
`ok`.

**Как проверить?** Сам C10 и есть проверка: команды §10.1, §10.3, §10.4;
A1–A13 чеклист; `git diff --check`; grep секретов:

```bash
grep -RInE '(sk-[A-Za-z0-9]|api[_-]?key|Bearer |OPENCODE_[A-Z])' \
  .context/live-smoke-phase2c.log .context/code-verification-report-board-phase2c.md
```

Ожидание: пусто.

**Definition of Done:** полный `npm test`/typecheck/diff-check зелёные;
targeted A12 зелёный; grep-инварианты Rework 2 (§10.1) совпадают: нет
`agentModels[roleAgent]`, есть `resolveStepModel`/`modelFor`/`selectedStackTasks`/
`persistedAgentUsageKnown`/`recomputedCardKnown`, `beforeSession` обязателен при
`maxCost`; `deus.json` создан heredoc'ом и принят (не `no_checks`); CLI
запускался из корня deus с `--cwd "$SMOKE"`, preflight `--help`/`--board`
пройден; live smoke обеих карточек выполнен после `ok`; `README.md` и
`NOTES.md` детерминированно проверены на merged-ветке; evidence содержит
фактическую сумму, per-session cost, возможный перелёт, фактический
HEAD/status/diff-hash, model parity (preflight/executor/ledger) и mixed-resume
evidence; заглушка `live evidence: planned (C10)` заменена; A1–A13 отмечены;
2c можно закрывать.

**Деградация/откат:** live overrun → cost-stop exit 1, evidence с фактической
суммой, не закрывать 2c; live smoke упал → blocked/interrupted по 2b, retry в
рамках порога; при необходимости остановить live — вернуть CLI-гейт и перестать
передавать `cardStack`, сохранив 2c-reader/ledger/board (OQ6/OQ7 a). Runtime
kill switch не добавляется.

**Риски:** card 1 задаст вопросы и не auto-approve — переформулировать goal в
рамках бюджета или признать smoke неудачным; card 2 не дойдёт до `done` —
cost-stop/failed evidence, 2c не закрыт; `notes`-check попадёт в фазу 1 и
заблокирует card 1 — закрывается двухфазным `deus.json` и проверкой
`README.md`/`NOTES.md` на merged-ветке; неизвестная цена модели — preflight
остановит до сессии; утечка секретов — redaction/grep; флейк тестов —
повторить, не ослаблять.

---

## 3. Финальный чеклист приёмки 2c

| ID | Проверка | Где доказано |
|---|---|---|
| A1 | pending до сессии, complete после; ключ/поля; team delta+key | C1/C2/C3; `reserves a pending usage key...`, `covers all eight...` |
| A2 | card→team crash, ровно один раз; fail-closed | C4/C7; `applies ... exactly once`, `does not open the next session...` |
| A3 | team→resume, без удвоения | C4; `does not re-apply ...` |
| A4 | новый run поднимает прошлый ledger; cap видит; prior один раз | C5 seam + C7 e2e; `stops the next session...`, `prior $0.3/$0.5`, `prior $0.6 stops`, `resume does not double` |
| A5 | unknown/pending/known-zero; resume пересчитывает knownness, session-unknown не лечится | C3/C5/C7; `never turns an unknown...`, `resume recomputes costKnown=true`, `keeps a genuine unknown...`, `keeps a session-task unknown separate from card knownness`, `keeps the run unknown after a session-task unknown across resume` |
| A6 | per-agent budget, preflight ролей, auto-lead; единый `modelFor`, parity preflight/executor/ledger | C6 unit/seam; `preflights a role model from the profile or stepModels`, `fails before claim when a role model has unknown price`, `records the executor model in the ledger` |
| A7 | совместимость `team.json` | C4; legacy/malformed tests |
| A8 | live CLI `stack\|stack_strict`; session-parity по выбранному набору | C8; cli-board/cli-team; `runs a session-only selection without stack roles`, `fails before claim for a selected stack card without roles` |
| A9 | C16/README/help; `live evidence: planned (C10)` | C9; grep |
| A10 | live smoke: две карточки, $0.5 — порог остановки, без deferral; model parity и mixed-resume evidence | C10 §10.3/§10.4; фактическая сумма, per-session cost, parity preflight/executor/ledger |
| A11 | typecheck, `npm test`, `git diff --check` | C10 §10.1 |
| A12 | 2b-инварианты сохранены | C10 targeted `team/card-stack/...` |
| A13 | схема доски v7 не менялась | C10 `board.test.ts`, diff |

2c считается закрытым только когда все A1–A13 отмечены, live evidence записан
(обе карточки `done`, фактическая сумма и per-session cost зафиксированы,
возможный перелёт одной сессии не скрыт), заглушка
`live evidence: planned (C10)` заменена фактами, а `SYSTEM_INVARIANTS.md` C16
не заявляет больше, чем проверено.
