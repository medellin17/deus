# SPEC: board phase 2c — cost + live evidence

> Task: 2026-12-08-board-phase2c
> Status: active — confirmed 2026-12-08 (OQ1–OQ7 решены пользователем)
> Amendment 2026-12-09: узкий фикс bookkeeping-`assignee` claim-holder
> разрешён решением пользователя; A1–A13, S1–S8 и остальные non-goals не
> меняются, scope 2c не переоткрывается.
> Базовая линия: HEAD `352ad5c` (`chore(tasks): archive board phase 2b`), ветка
> `master`, дерево чистое
> Дата SPEC: 2026-12-08
> Проект: deus V2 runner (`src/v2`)
> Контракт phase 2: [tasks/2026-12-07-board-phase2b/SPEC.md](tasks/2026-12-07-board-phase2b/SPEC.md)
> (подтверждён 2026-12-07, Q1–Q5); для 2c обязательны §3.2 (строка 2c),
> §3.5 «Не входит в 2b (2c)», §9 целиком, §11.1 (2c), §11.5, §11.6 (2c),
> §6.2/§6.3, §13, §14.
> 2a: done 2026-12-07, архив `tasks/2026-12-07-board-phase2a/`
> 2b: done 2026-12-08, архив `tasks/2026-12-07-board-phase2b/`
> Связанные документы:
> [tasks/2026-12-07-board-phase2b/PLAN.md](tasks/2026-12-07-board-phase2b/PLAN.md)
> (раздел «Явно не входит (2c)»),
> [tasks/2026-12-07-board-phase2b/STATUS.md](tasks/2026-12-07-board-phase2b/STATUS.md),
> [tasks/2026-12-07-board-phase2b/code-verification-report-board-phase2b.md](tasks/2026-12-07-board-phase2b/code-verification-report-board-phase2b.md)
> (C13 pass, 1068/1068, live не запускался),
> [SYSTEM_INVARIANTS.md](SYSTEM_INVARIANTS.md) C16:424–482,
> [src/v2/README.md](src/v2/README.md) разделы «Стоимость»,
> «Stack-карточки», «Модель и стоимость», «Ограничения среза».
> Решение о scope: phase 2 — одна задача с тремя этапами (2a→2b→2c). Этот
> документ не переоткрывает Q1–Q5, не меняет архивные 2a/2b, не ослабляет
> gate/merge/accept и не добавляет поведения сверх §9/§11.1 (2c)/§11.5/
> §11.6 (2c)/§3.5 контракта phase 2. Это SPEC, а не PLAN: карточки реализации, файлы и порядок
> работ здесь не задаются.

## 1. Проблема и цель 2c

### 1.1. Проблема

2b довёл stack-карточку до `done` через внешний merge/accept, но стоимость
осталась сознательно fail-closed заглушкой:

- любая stack-карточка в `team.json` отдаётся как `costKnown=false`, даже
  успешная и даже recovery без сессии; `summary.cost` не отражает её ledger;
- `card.json.usage` уже копится по сессиям, но не сверяется с `team.json`;
  `summary.appliedUsageKeys` отсутствует, exactly-once не гарантирован;
- `--max-cost` вместе со stack-карточкой отказывает до сессии
  (`cost_not_ready`), поэтому живой mini-stack нельзя запускать под cap;
- per-agent budget и cost-preflight ролей к stack-путям не подключены;
- live-CLI `--board-flow stack|stack_strict` и `set-flow` в stack отклоняются
  `invalid_input`, а `--team-run` не получает stack runtime;
- live smoke не выполнялся, финального C16 для 2c нет.

Если оставить это как есть, живой mini-stack либо останется выключенным, либо
будет запускаться без честного учёта денег: неизвестная стоимость превратится
в ложный ноль, cap можно будет обойти новым run, а `team.json` будет врать о
трате. 2c снимает именно эту заглушку, а не меняет контракт phase 2.

### 1.2. Цель

Сделать стоимость stack-карточки достоверной и управляемой, затем включить
живой flow и доказать его живым прогоном:

1. pending/complete ledger в `card.json`, exactly-once сверка с `team.json`,
   `appliedUsageKeys`.
2. Трёхзначная стоимость: известный ноль, известное число, unknown; unknown
   никогда не выдаётся за `$0`.
3. Per-agent budget mini-stack и cost-preflight всех ролей и эффективной
   модели implementer до claim/платной сессии.
4. `--max-cost` снова работает для stack-карточек: cap видит прошлый ledger
   нового run и не обходится retry/новым run.
5. Live-CLI `flow=stack|stack_strict` включается только после cost-гейта.
6. Live smoke с явным бюджетом/подтверждением и evidence без секретов.
7. Финальный `SYSTEM_INVARIANTS.md` C16 и docs delta.

### 1.3. Место 2c

2c — последний этап phase 2. 2a дала durability/planning, 2b — implementing и
внешний merge/accept, 2c — стоимость и live evidence. 2c не переделывает 2b:
все инварианты gate/merge/accept, sequential implementing, lock+CAS, hash guard,
resume, cancel и external merge сохраняются без изменений.

## 2. Что уже подтверждено phase 2 и не переоткрывается

| Решение | Подтверждено | Что 2c не меняет |
|---|---|---|
| Q1: phase 2 = 2a → 2b → 2c | 2026-12-07; 2a done, 2b done | 2c — последний этап, не новая фаза и не пересборка 2a/2b |
| Q2: hybrid recovery `stack_run` без `card.json` | 2026-12-07 | auto-rediscover только без approval/usage; иначе `blocked` + `reset-stack` |
| Q3: `set-flow` только из `backlog`, при `stack_run=NULL` и без `card.json` | 2026-12-07 | 2c не ослабляет проверки `Board.setFlow` |
| Q4: mini-stack включает implementing/verifying/closing; commit/merge/accept — внешний team | 2026-12-07 | `done` только после `verification.status=passed` и post-merge gate |
| Q5: plain `stack_run` (`run-…`), версия/ledger в `card.json` | 2026-12-07 | На доске нет `spec_hash`/`phase`/`cost`; `Board` не читает `card.json` |
| 2b §15: per-card lock + CAS, один writer `card.json` | 2b verified | Формат/поведение lock+CAS не ослабляются |
| 2b §3.5: implementing/verifying/closing, Q5-маршрутизация, hash guard, resume, cancel, изоляция, worktree lifecycle | 2b verified | Всё остаётся regression-требованием 2c |
| Gate/merge/accept, sequential internal cards, no auto-accept/auto-merge/per-card merge | phase 2 contract | Не меняются и не ослабляются |
| `flow=session` parity | phase 1/2a/2b | Одна executor-сессия, прежние prompt/gate/merge/accept, без `stack_run`/`card.json` |

2c добавляет только то, что уже требуется §3.5 (2c), §9, §11.1 (2c), §11.5 и
§11.6 (2c) контракта phase 2. Если формулировка 2c расходится с этими пунктами,
прав тот контракт, а не этот документ.

## 3. Факты HEAD `352ad5c`

### 3.1. Что есть и чего нет в коде

| Область | HEAD `352ad5c` | Где |
|---|---|---|
| `CardUsageState` и форма записи | **ЕСТЬ**: `pending \| complete`; `CardUsage` уже содержит `usageKey`, `sessionId`, `role`, `agent`, `model`, `attempt`, `phase`, `cost?`, `costKnown`, `state`, `recordedAt` | `card-checkpoint.ts:37`, `:120-134` |
| `usageKey` и уникальность | **ЕСТЬ**: `${stackRun}/${taskId}/${index+1}`, позиционный, дубликаты запрещены | `card-checkpoint.ts:280-314` |
| Producer `pending` и обновление записи | **НЕТ**: `appendUsage` только добавляет запись, ключ = `usage.length+1`, `state` по умолчанию `complete`; функции обновления существующей записи нет | `card-checkpoint.ts:774-818` |
| `sessionId` в ledger | **ЕСТЬ, но обязателен**: валидация требует непустой `sessionId` у любой записи; `appendUsage` тоже | `card-checkpoint.ts:294`, `:785-787` |
| `appliedUsageKeys` | **НЕТ**: в `TeamRunSummary`/`TeamRunRecord` поля нет; слово встречается только в доках 2c | `team-state.ts:31-63`; `src/v2/README.md:831`, `:1280`, `:1321` |
| Reconciliation `card.json ↔ team.json` | **НЕТ**: stack-результат жёстко `cost: 0, costKnown: false`; `summary.cost` считается из session-задач и lead, stack-результат добавляет 0 и `false` | `team.ts:1156-1167`, `:2524-2542`, `:2635-2637` |
| Cost-поля `CardStackResult` | **НЕТ**: только `status`, `card`, `error?`, `closing?` | `card-stack.ts:133-140` |
| Per-agent budget mini-stack | **ЧАСТИЧНО**: registry/budget/clamp/`agentBudgetError`/`usageOf` есть и используются session-путём; `card-stack` их не получает и не применяет | `registry.ts:16-21`, `:296-374`, `:416-441`; `team.ts:1646`; `stack.ts:1169`; `card-stack.ts:95-116` |
| Cost-preflight ролей stack | **НЕТ в card-пути**: `preflightCostCap` есть и проверяет модели team-задач, но `card-stack` моделей ролей не префлайтит; `assertStackAvailability` проверяет только доступность агентов/моделей | `pricing.ts:61-73`; `team.ts:2313-2319`; `team.ts:301-398`; `:1175` |
| `--max-cost` + stack | **ЕСТЬ как отказ**: `card-stack` возвращает `cost_not_ready` до сессии; team-уровень отказывает с `flow=stack cannot enforce --max-cost` | `card-stack.ts:2195-2208`; `team.ts:2294-2309` |
| Live-CLI `flow=stack\|stack_strict` | **НЕТ**: `add`/`set-flow` отклоняются `invalid_input`; `--team-run` не получает `cardStack` в `runCodingTeam` | `cli.ts:650-660`, `:211`, `:1826-1840`; `cli.ts:2264-2280` |
| Board schema v7, card lock+CAS | **ЕСТЬ** (2b): v7, `flow`/`stack_run`, per-card lock+CAS, один writer `card.json` | `store.ts`, `card-checkpoint.ts`, `card-lock` tests; C16:424–482 |
| 2b evidence | **ПОДТВЕРЖДЕНО**: 1068/1068 tests, typecheck 0, diff-check 0, live/paid не запускались | `code-verification-report-board-phase2b.md` |

### 3.2. Следствия для 2c

Это не новые требования, а прямые следствия §9.2/§11.5:

- **Pending, записанный до сессии, не может иметь настоящий `sessionId`**, а
  текущая валидация требует непустой `sessionId` у любой записи. 2c обязан
  сделать pending валидным без `sessionId` и оставить complete с обязательным
  `sessionId`.
- **Нужен путь обновления существующей usage-записи** (`pending → complete`);
  append-only остаётся в смысле «не удалять и не перенумеровывать», но не
  запрещает эту единственную замену состояния.
- **`CardStackResult`/`runStackTask` не несут стоимость**, поэтому 2c должен
  отдавать в team новую стоимость и её knownness, не дублируя прошлый ledger.
- **`summary.cost` считается из in-memory `workCost`**, поэтому новый run с
  прошлым `stack_run` должен поднять ledger до первой сессии, иначе cap и
  `agentUsage` увидят не всё.
- **Live CLI не просто снимает строку запрета**: нужно передать stack runtime
  в `--team-run`, иначе карточка дойдёт до `flow=stack disabled in this build`.
- **`card-stack` не знает budget/preflight ролей**: одного снятия
  `cost_not_ready` недостаточно, иначе cap останется невыполнимым.

## 4. Scope 2c

### S1. Ledger: pending/complete, без переиспользования ключа

**Что должно стать правдой:**

- Перед каждой платной сессией карточка резервирует стабильный `usageKey` и
  пишет pending-запись с `role`/`agent`/`model`/`attempt`/`phase`.
- После сессии та же запись получает `sessionId`, `cost` (если известен),
  `costKnown` и `state=complete`.
- `usageKey` не переиспользуется: retry после pending получает новый ключ;
  старый pending остаётся в ledger как unknown evidence.
- Pending после падения не превращается в `$0`; complete без `sessionId`
  недопустим; pending с `cost` недопустим.
- Запись/обновление идёт только через `card-checkpoint`, под per-card lock и
  CAS; второго writer нет.

**Трассировка:** §9.2 п.1–2, п.5; §11.5 п.1 и п.4.

### S2. Exactly-once reconciliation `card.json ↔ team.json`

**Что должно стать правдой:**

- `team.json.summary.appliedUsageKeys` — optional-массив строк; отсутствие
  читается как пустой массив; невалидное значение — `invalid_checkpoint`.
- Delta и ключ применяются одной атомарной записью `team.json` (tmp → rename):
  `summary.cost`, `agentUsage` и `appliedUsageKeys` не могут разъехаться.
- На resume того же run уже применённые ключи не применяются повторно; на
  новом run с существующим `stack_run` прошлый ledger поднимается ровно один
  раз в этот новый `team.json`.
- Падение между complete в `card.json` и записью `team.json` лечится
  повторной сверкой; падение после записи не удваивает.
- Pending-ключ не попадает в `appliedUsageKeys` до complete; иначе поздняя
  complete-запись потеряет стоимость.

**Трассировка:** §9.2 целиком; §11.5 п.1–3.

### S3. Unknown ≠ 0, known zero, cap

**Что должно стать правдой:**

- Стоимость остаётся трёхзначной: известный ноль, известное число, unknown.
  Free-модель даёт `costKnown=true, cost=0`, а не unknown.
- Pending после падения и complete с `costKnown=false` дают
  `costKnown=false`; unknown не подставляется как 0 в `summary.cost`.
- При `--max-cost` неизвестная стоимость запрещает новую платную сессию до
  того, как стоимость станет известной или cap не снят явно.
- Cap проверяется по агрегату (прошлый ledger + текущий run + lead), а не по
  локальному счётчику mini-stack; новый run не обходит cap.
- `maxCost=0` не запускает работу; `--no-max-cost` снимает глобальный cap, но
  не отменяет per-agent budget из registry.

**Трассировка:** §9.1, §9.4; §11.5 п.3–4; §13 (риски стоимости).

### S4. Per-agent budget и cost-preflight ролей

**Что должно стать правдой:**

- Бюджет берётся из registry (`maxCost`, `maxSteps`) и клампится к run-cap,
  как в session/stack-пути; применяется к каждой роли mini-stack.
- Перед сессией роли: `maxSteps` не превышен; при `maxCost` стоимость роли
  известна и меньше лимита; unknown при заданном `maxCost` — отказ до сессии.
- Spend/sessions роли включают сверенный ledger прошлых и текущих сессий
  карточки; resume/новый run не сбрасывают бюджет агента.
- До claim/первой платной сессии проверяются все роли stack и эффективная
  модель implementer (включая card-override и local-fallback, если local
  может быть выбран); неизвестная цена модели при cap — отказ до мутации
  доски/worktree/card.
- Auto-lead остаётся в `team.leadCost`; его сессии не попадают в ledger
  карточки и не считаются per-agent budget mini-stack.

**Трассировка:** §9.1, §9.4; §11.5 п.5; Q5 (маршрутизация implementer).

### S5. Совместимость `team.json`

**Что должно стать правдой:**

- Старый `team.json` без `appliedUsageKeys` читается как пустой массив.
- Битая форма `appliedUsageKeys` — `invalid_checkpoint`, не молчаливый ноль.
- `summary.awaitingSpec` и остальные поля не регрессируют.
- `summary.cost` остаётся суммой work+lead в прежнем смысле; `leadCost` и
  `leadCostKnown` не меняются.

**Трассировка:** §9.2 (последний абзац), §10; §11.5 п.6.

### S6. Включение live-CLI `flow=stack|stack_strict`

**Что должно стать правдой:**

- После cost-гейта `--board-task add --board-flow stack|stack_strict` создаёт
  карточку с нужным `flow`; `set-flow` в stack разрешён по правилам Q3
  (только `backlog`, `stack_run=NULL`, без `card.json`).
- `--team-run` на stack-карточке получает stack runtime и выполняет
  mini-stack, а не падает с `flow=stack disabled in this build`.
- `--max-cost` + stack больше не даёт `cost_not_ready`: работает preflight,
  reconciliation и cap из S2–S4.
- `flow=session` не меняется: те же prompt/gate/merge/accept, без
  `stack_run`/`card.json`.
- Новых CLI-команд, флагов и exit-кодов нет; help/README описывают живой flow.

**Условие включения:** S6 не считается выполненным, пока S1–S5 и acceptance
A1–A7 не зелёные. SPEC не задаёт порядок карточек реализации; это гейт, а не
план.

**Трассировка:** §3.2 (строка 2c), §11.1 (2c), §7.4, §7.5, §10.

### S7. Live smoke и финальный C16 / live evidence

**Что должно стать правдой:**

- Live smoke выполняется с явным бюджетом и подтверждением запуска; без
  секретов в отчётах.
- Evidence фиксирует: дату/commit, flow, board id/`stack_run`, команды, фазы,
  сессии/модели, `summary.cost`/`costKnown`/`leadCost`, ledger карточки,
  `appliedUsageKeys`, финальный board status и merge/accept.
- `SYSTEM_INVARIANTS.md` C16 фиксирует: flow/`stack_run`, `card-checkpoint`,
  hash guard, resume matrix, cost reconciliation, per-agent budget,
  external merge/accept.
- `src/v2/README.md`/CLI help больше не заявляют, что reconciliation/
  per-agent budget/live flow «остаются 2c и выключены».

**Трассировка:** §3.5 «Не входит в 2b (2c)»; §11.6 (2c); §11.5.

### S8. Сохранить 2b без изменений

**Что должно остаться правдой:**

- gate/verdict/merge/post-merge gate/`submit`/`accept` не ослаблены;
  `done` — только после `verification.status=passed` и post-merge gate.
- Внутренние карточки выполняются последовательно в одном worktree;
  параллельных внутренних карточек нет.
- `card.lock` + CAS, один writer `card.json`, hash guard SPEC/PLAN,
  resume same-run/cross-run, safe-boundary cancel `claimed/running/review`,
  внешний commit/merge/submit/accept, изоляция двух stack-карточек,
  worktree lifecycle — без изменений.
- `flow=session` регрессионно не меняется.

**Трассировка:** §3.5 п.1–12; §11.3 (2b); §11.4 (2b); §11.7; §14.

## 5. Non-goals

- Conductor, миссии, mission contract, Steward, drift-лог.
- Визуальный UI/холст, mermaid-редактор, Electron.
- V1 DAG (`src/dag/`), `DAGEngine` и DAG-фичи вне доски.
- Параллельные внутренние карточки mini-stack, неограниченный fan-out,
  per-card branch/merge.
- Автоматический `accept`, auto-merge, ослабление gate, per-card merge.
- Шаг 4 из `DESIGN-BOARD-IDEAS.md` (финальный gate после N merge).
- Изменение `deus.json`, `.opencode/**`, V1, дизайн-документов, архивов 2a/2b.
- Новые колонки/индексы `board.db`; схема остаётся v7, `Board` остаётся
  единственным писателем статусов.
- Второй writer `card.json`/`team.json`; хранение `spec_hash`/`phase`/`cost` на
  доске; перенос `SPEC.md`/`PLAN.md` в корень проекта или worktree.
- Новые CLI-команды и новые exit-коды.
- Учёт стоимости переходов доски, `--board`, `--board-graph`, `spec-ready`,
  approval, gate/checks, commit/merge/apply, заметок и событий.
- Live/paid прогон без явного бюджета и подтверждения.
- Изменение `spec-ready` для `flow=session` (P7 phase 1) и `awaiting_spec`
  семантики доски.
- Runtime kill switch live flow: не добавляется (OQ6); откат live flow —
  возврат CLI-гейта и остановка передачи stack runtime, а не новый флаг.
- Починка residual 2b (`tookOverStale` attribution, deferred-Promise cancel,
  stackFinalIdentity mismatch): известные ограничения, в 2c не входят;
  отдельных карточек нет, PLAN может зафиксировать их как известные, но не
  чинит.
- **Amd 2026-12-09, узкое исключение:** сквозной
  `awaiting_spec`→`spec-ready`→`resume` — не residual, а обязательный путь
  A10. Разрешён только фикс bookkeeping-`assignee` claim-holder (team
  lead/actor), из-за которого resume падает `unknown_agent` до claim;
  семантика `awaiting_spec`/`spec-ready`, `flow=session`, gate/merge/accept
  и прочие residual не меняются.

## 6. Сценарии

### L1. Pending → complete → team delta (happy path)

1. Карточка `flow=stack` (live после S6 или через Board API в тестах) получает
   claim/worktree/start и `stack_run`.
2. Перед первой платной сессией в `card.json` появляется pending-запись с
   ключом `${stackRun}/${taskId}/${seq}`, ролью, агентом, моделью, attempt,
   phase; `cost` отсутствует, `costKnown=false`.
3. Сессия завершается; та же запись становится complete с `sessionId`,
   `cost`/`costKnown` (known или unknown).
4. `team.json` одной атомарной записью получает delta в `summary.cost`/
   `agentUsage` и ключ в `summary.appliedUsageKeys`.
5. Внешний путь 2b делает commit/merge/post-gate/submit/accept; `done`.

### L2. Падение между pending и complete

1. Процесс убит после pending, до complete (или до создания сессии).
2. Pending остаётся в ledger; `costKnown=false`, не `$0`.
3. Resume не переиспользует ключ: новая попытка получает новый ключ; старый
   pending остаётся unknown evidence.
4. С `--max-cost` новая платная сессия запрещена, пока unknown не разрешён
   явно; без cap прогон может продолжиться, но `summary.costKnown=false`.
5. Merge/accept не получают ложного «known zero».

### L3. Падение между complete в card и team.json

1. Complete-запись durable в `card.json`; `team.json` ещё без ключа/delta.
2. Resume/новый run видит ключ, которого нет в `appliedUsageKeys`, и применяет
   delta ровно один раз.
3. Повторный resume того же run ключ уже видит и ничего не добавляет.
4. `summary.cost`/`agentUsage` не теряют и не удваивают сессию.

### L4. Падение после записи team.json

1. `team.json` уже содержит ключ и delta.
2. Resume не применяет ключ повторно; сумма не меняется.
3. Card ledger остаётся audit-источником; `appliedUsageKeys` — guard от
   двойного счёта.

### L5. Новый run с прошлым ledger

1. Карточка привязана к `stack_run=A`; в `card.json` уже есть complete-записи
   прошлых сессий.
2. Запускается новый `--team-run` с `runId=B` (без `--resume`).
3. Runner использует `task.stackRun=A`, не создаёт второй `card.json` и
   поднимает прошлый ledger в `team.json` нового run до первой сессии.
4. `summary.cost`/`agentUsage` включают прошлые сессии ровно один раз;
   `--max-cost` видит их до новой сессии и не даёт обойти cap.
5. `retry`/`cancel`/`reset-stack` сохраняют прежние правила 2b.

### L6. Unknown, known zero и cap

1. Провайдер не дал стоимость: complete с `costKnown=false`; `summary.cost`
   не получает ложный 0; `summary.costKnown=false`.
2. Free-модель (`opencode-go/hy4-flash-free` и т.п.): `cost=0`,
   `costKnown=true`; это known zero, а не unknown.
3. Pending после падения: unknown; с `--max-cost` новая платная сессия не
   стартует, команда завершается cost-stop (exit 1), evidence сохраняется.
4. Без `--max-cost` unknown не блокирует новые сессии, но отчёт остаётся
   `costKnown=false`; unknown не превращается в `$0`.
5. `maxCost=0` не запускает работу; `--no-max-cost` снимает глобальный cap,
   per-agent budget из registry остаётся.

### L7. Per-agent budget и preflight

1. У роли в registry есть `maxSteps`/`maxCost`; перед сессией роли проверяется
   usage агента, включая прошлый ledger карточки.
2. Лимит достигнут или стоимость unknown при `maxCost` — сессия не
   открывается; причина видна в результате/прогрессе; доска не получает
   ложный `done`.
3. `--max-cost` + неизвестная цена роли/эффективной модели implementer —
   ошибка до claim; board/worktree/card не мутируются, стоимость не появляется.
4. Card `assignee`/`model` влияют только на implementer; explicit override
   ведёт в paid; local используется только без override; local-модель тоже
   проходит preflight, если может быть выбрана.
5. Auto-lead стоимость остаётся в `leadCost`, не в ledger карточки и не в
   per-agent budget mini-stack.

### L8. Включение live CLI

1. После cost-гейта `--board-task add --board-flow stack` создаёт карточку
   `flow=stack`; `stack_strict` — `flow=stack_strict`; `session` работает как
   раньше.
2. `set-flow` в stack разрешён только из `backlog`, при `stack_run=NULL` и без
   `card.json`; иначе `invalid_transition`.
3. `--team-run` на stack-карточке запускает mini-stack, а не падает с
   `flow=stack disabled in this build`.
4. `--max-cost` + stack проходит preflight/reconciliation; `cost_not_ready`
   для этого пути больше не возникает.
5. `flow=session` регрессионно не меняется; `--board`/`--board-graph` остаются
   read-only.

### L9. Откат live-гейта

1. Если live flow нужно остановить, возвращается CLI-запрет на
   `--board-flow stack|stack_strict` и отключается передача stack runtime в
   `--team-run`.
2. Новые stack-карточки не создаются; существующие stack-карточки
   останавливаются до claim/сессии с понятной ошибкой 2b, без новых трат.
3. `stack_run`, `card.json`, ledger и board status сохраняются; после
   восстановления гейта карточка продолжается по resume-матрице.
4. Runtime kill switch не добавляется (OQ6): откат — только возврат CLI-гейта
   и остановка передачи stack runtime.
5. Полный откат на бинарь 2b требует отсутствия unresolved pending-карточек
   (OQ7 a); иначе сохраняется 2c-reader (см. §9).

### L10. Live smoke

1. Пользователь даёт явный текстовый `ok` в чате; общий бюджет — $0.5 (USD)
   на весь smoke: порог остановки, а не жёсткий потолок (новая платная сессия
   не стартует при известной трате ≥ $0.5); полигон — scratch git-репозиторий
   в `/tmp/opencode`, вне рабочего дерева deus.
2. Карточка 1 (`flow=stack` без вопросов) проходит auto-approval →
   implementing → verifying → closing → внешний merge/accept → `done`.
3. Карточка 2 (`flow=stack_strict` или `flow=stack` с вопросами) проходит
   `awaiting_spec` → `spec-ready` → resume → implementing → verifying →
   closing → внешний merge/accept → `done`.
4. Обе карточки идут в общем бюджете $0.5 (порог остановки); неизвестная цена
   модели — отказ до сессии; фактический перелёт не более одной сессии
   фиксируется в evidence.
5. Evidence пишет verifier: раздел в
   `.context/code-verification-report-board-phase2c.md` + redacted лог
   `.context/live-smoke-phase2c.log`; содержит фактическую сумму
   (known/unknown), стоимость каждой сессии, knownness и applied keys;
   секреты, токены и env не выводятся.
6. Explicit deferral не принимается: без live smoke 2c не закрывается.

## 7. Контракты данных

### 7.1. `card.json.usage[]`

| Поле | pending | complete |
|---|---|---|
| `usageKey` | `${stackRun}/${taskId}/${seq}`, стабильный | тот же ключ |
| `sessionId` | может отсутствовать/быть пустым (сессии ещё нет) | обязателен непустой |
| `role`, `agent`, `model`, `attempt`, `phase` | обязательны | обязательны |
| `cost` | отсутствует | присутствует при `costKnown=true`; отсутствует при `false` |
| `costKnown` | `false` | `true` для known (включая known zero), `false` для unknown |
| `state` | `pending` | `complete` |
| `recordedAt` | есть | есть |

Правила:

- `usageKey` позиционный и уникальный; дубликаты запрещены. Ключ не
  переиспользуется после pending/retry.
- Ledger append-only в смысле «не удалять и не перенумеровывать»; единственный
  разрешённый переход записи — `pending → complete`.
- Pending с `cost` или complete без `sessionId` — `invalid_checkpoint`.
- Обновление pending→complete идёт под per-card lock и CAS, только через
  `card-checkpoint`; `Board`/`team` не пишут файл напрямую.
- Падение после pending оставляет unknown evidence; новый ключ не
  переиспользует старый.
- `version` остаётся 1; complete-записи 2a/2b читаются без миграции; pending —
  новая допустимая запись того же version (см. §9 про откат).

### 7.2. `team.json`

| Поле | Контракт |
|---|---|
| `summary.appliedUsageKeys` | optional `string[]`; отсутствие = `[]`; не массив строк — `invalid_checkpoint` |
| `summary.cost` | известная сумма work+lead в прежнем смысле; unknown не подставляется как 0 |
| `summary.costKnown` | `false`, если любая применённая запись unknown, есть неразрешённый pending или unknown у session/lead; не «липкий» после разрешения pending |
| `summary.leadCost`, `leadCostKnown` | без изменений; auto-lead не входит в ledger карточки |
| `agentUsage` | per-agent `cost`/`costKnown`/`sessions`; complete-запись добавляется один раз; pending не считается сессией, но unknown при `maxCost` блокирует budget этого агента |

Правила сверки:

| Состояние записи | Действие в `team.json` | Ключ в `appliedUsageKeys`? | `costKnown` |
|---|---|---|---|
| pending | delta нет; unknown учитывается для cap/budget | нет | `false` (пока pending не разрешён) |
| complete, known | добавить `cost` в `summary.cost`/`agentUsage` | да, в той же записи | не меняется |
| complete, unknown | денежную delta не добавлять; выставить unknown | да, в той же записи | `false` |
| уже applied | ничего не добавлять | остаётся | не меняется |
| pending → complete в том же прогоне | применить complete один раз | да, при complete | пересчитать, не оставлять липкий `false` |

- Delta, `agentUsage` и ключ пишутся одной атомарной записью `team.json`
  (tmp → rename); частичной записи нет.
- Exactly-once — в пределах одного `team.json`. Новый run с прошлым
  `stack_run` импортирует прошлый ledger один раз в свой файл; исторические
  `team.json` не переписываются.
- Applied-ключ не применяется повторно. Если card и team расходятся по уже
  применённому ключу, это сигнал повреждения: сумма не пересчитывается молча;
  прогон останавливается с понятной ошибкой.
- `summary.awaitingSpec` и остальные поля не меняются.

### 7.3. Результат stack-задачи и `summary`

- `TaskRunResult.cost` stack-задачи — **только новая** известная стоимость
  сессий этой попытки/прогона; прошлый ledger не дублируется в result.
- Прошлый ledger поднимается в `summary`/`agentUsage` через reconciliation до
  первой сессии; `summary.cost` — общий агрегат (прошлый + новый + lead).
- `TaskRunResult.costKnown=false`, если новая стоимость unknown или
  reconciliation/наблюдаемый ledger содержит unknown; recovery без сессии не
  должен выдавать unknown за known, если ledger не полностью known.
- `summary.costKnown` — агрегатный флаг; он не может быть `true`, пока есть
  unresolved pending или неизвестная применённая запись.

### 7.4. Per-agent budget mini-stack

- Источник: registry `budget { maxCost?, maxSteps? }`; `clampBudget` к run-cap,
  как в session/stack.
- Применяется к каждой роли stack, включая implementer на closing-сессии и
  `implementer-local`, если он выбран; auto-lead исключён.
- Перед сессией: `maxSteps` по завершённым сессиям не превышен; при `maxCost`
  usage агента known и меньше лимита; unknown при `maxCost` — отказ до сессии.
- Usage агента включает сверенный ledger прошлых и текущих сессий карточки;
  resume/новый run бюджет не сбрасывают.
- `--no-max-cost` снимает только глобальный cap; registry-бюджеты остаются.

### 7.5. Cost-preflight и cap

- До claim/первой платной сессии проверяются все роли stack и эффективная
  модель implementer (card-override, иначе local/paid по Q5; local-модель —
  если может быть выбрана).
- `--max-cost` + неизвестная цена любой из этих моделей — ошибка до claim;
  board/worktree/card не мутируют, стоимость не появляется.
- `--max-cost` проверяется по агрегату: прошлый ledger + текущий run + lead.
  Новая paid-сессия не стартует, если aggregate unknown или `knownSpent >= cap`;
  существующая семантика cost-stop (exit 1) сохраняется.
- `maxCost=0` не запускает работу. `--no-max-cost` явно снимает глобальный cap.
- `cost_not_ready` для stack-пути удаляется только после включения S2–S4;
  другие пути и exit-коды не меняются.

### 7.6. Live CLI и live evidence

- `add`/`set-flow` принимают `stack|stack_strict`; `session` — как раньше;
  значения вне enum — `invalid_input`.
- `set-flow` не обходит Q3: только `backlog`, `stack_run=NULL`, без
  `card.json`.
- `--team-run` передаёт stack runtime; `flow=session` не получает
  `stack_run`/`card.json`.
- Live smoke: общий бюджет **$0.5 (USD) — порог остановки (stop threshold), не
  жёсткий потолок**: цель — не превышать $0.5 по факту; существующая семантика
  `--max-cost` не даёт стартовать новой платной сессии, когда известная трата
  достигла/превысила порог, но фактическая трата может превысить его не более
  чем на одну сессию. Evidence фиксирует фактическую стоимость (known/unknown)
  и стоимость каждой сессии, включая возможный перелёт одной сессии. Модели —
  по stack-профилю registry, неизвестная цена — отказ до сессии; полигон —
  отдельный scratch git-репозиторий в `/tmp/opencode`, вне рабочего дерева
  deus (OQ1).
- Подтверждение запуска — явный текстовый `ok` пользователя в чате; нового
  CLI-флага или команды нет (OQ2).
- Покрытие — две карточки в общем бюджете: `flow=stack` без вопросов
  (auto-approval → `done`) и `flow=stack_strict`/`flow=stack` с вопросами
  (`awaiting_spec` → `spec-ready` → resume → `done`) (OQ3).
- Live smoke evidence — раздел в финальном
  `.context/code-verification-report-board-phase2c.md` плюс redacted лог
  команд `.context/live-smoke-phase2c.log` (пишет verifier); содержит: дату,
  commit, board id, flow, `stack_run`, команды, фазы, session id/модели,
  `card.json.usage`, `summary.cost`/`costKnown`/`leadCost`, `agentUsage`,
  `appliedUsageKeys`, финальный board status, merge/accept evidence,
  фактически потраченный бюджет (known/unknown) и стоимость каждой сессии
  (OQ4).
- В evidence нет токенов, ключей, env-значений и сырых payload сессий.

## 8. Design brief: состояние, инварианты, границы

### 8.1. Модель состояния

Для каждой ledger-записи и её отражения в team:

```text
States: none | pending | complete_known | complete_unknown | applied
Events: reserve | session_known | session_unknown | crash | reconcile | resume

| State            | Event           | Next              | Effect                         | Guard                    |
|------------------|-----------------|-------------------|--------------------------------|--------------------------|
| none             | reserve         | pending           | append pending, key            | before paid session      |
| pending          | session_known   | complete_known    | set sessionId/cost, state      | session finished         |
| pending          | session_unknown | complete_unknown  | set sessionId, costKnown=false | session finished         |
| pending          | crash           | pending           | no cost, no applied key        | process dies             |
| complete_known   | reconcile       | applied           | delta + key atomically         | key not applied          |
| complete_unknown | reconcile       | applied           | unknown + key atomically       | key not applied          |
| applied          | resume          | applied           | skip                           | key present              |
| pending          | reconcile       | pending           | run unknown, no applied key; cap blocks if set | no complete |
```

Запрещённые состояния:

- pending с `cost`; complete без `sessionId`; unknown с `costKnown=true`.
- pending-ключ в `appliedUsageKeys`.
- complete-ключ, применённый дважды; delta без ключа или ключ без delta.
- `costKnown=true` при unresolved pending в ledger карточки.
- `flow=session` с `card.json`/`stack_run`; второй writer `card.json`/
  `team.json`.

### 8.2. Один writer и границы

| Состояние | Writer | Readers |
|---|---|---|
| `card.json.usage` | `card-checkpoint` | card-stack, team, CLI (через API) |
| `team.json.summary`/`agentUsage`/`appliedUsageKeys` | team runner под run-lock | CLI, resume, человек |
| `board.db` status/flow/stack_run | `Board` | team, CLI, graph |
| live CLI gate | CLI/team wiring | человек, тесты |

- `card-checkpoint` скрывает pending/complete, lock и CAS за своим интерфейсом;
  вызывающие не трогают файл.
- Reconciliation скрывает `appliedUsageKeys` и атомарную запись `team.json`;
  card-stack сообщает только исход сессии, а не пишет team.
- CLI не получает нового writer-а; он только вызывает существующие API.
- Live gate — отдельный seam: его можно вернуть, не меняя ledger/reconciliation.

### 8.3. Инварианты

1. **Exactly-once:** каждая complete-запись применяется к `team.json` не более
   одного раза; applied-ключ — доказательство.
2. **Unknown ≠ 0:** pending/unknown не превращаются в `$0`; known zero
   остаётся known zero.
3. **Cap видит агрегат:** прошлый ledger + текущий run + lead; новый run не
   обходит cap.
4. **Pending не applied:** ключ добавляется только после complete.
5. **Атомарность:** delta, `agentUsage` и ключ — одна запись `team.json`.
6. **Пересчёт knownness:** `costKnown` не остаётся липким после разрешения
   pending; unresolved pending всегда даёт `false`.
7. **2b сохраняется:** gate/merge/accept, sequential, lock+CAS, hash guard,
   resume, cancel, external merge не меняются.
8. **Claim-holder — bookkeeping:** непустой `assignee`, который `Board.claim`
   записал для team lead/actor, не является worker-override и не блокирует
   `spec-ready`/resume/preflight (`unknown_agent`/`invalid_input`). Worker
   по-прежнему определяется явным `assignee`/`model` карточки (Q5) или
   fallback профиля.

### 8.4. Альтернативы и почему отклонены

- **Считать `team.json` источником истины по стоимости карточки.** Отклонено:
  ledger сессий durable в `card.json`, а `team.json` — агрегат run; иначе
  cross-run resume и evidence теряют источник.
- **Cap по локальному счётчику mini-stack.** Отклонено §9.1: cap общий для
  team-прогона и должен видеть прошлый ledger.
- **Писать pending как `$0`.** Отклонено §9.1: unknown ≠ 0; это позволяло бы
  обходить cap.
- **Добавлять отдельное cost-хранилище/БД.** Отклонено: новый source of truth,
  миграции и сложность вне scope; достаточно optional-поля в `team.json`.
- **Применять pending-ключ сразу.** Отклонено: поздняя complete-запись
  потеряет стоимость; pending не должен попадать в applied.

### 8.5. Бюджет сложности

- Новое хранилище не вводится; нового writer-а нет.
- В `team.json` добавляется одно optional-поле `appliedUsageKeys`.
- В `card.json` — один переход `pending → complete`, без удаления/перенумерации.
- Один reconciliation-контур; без нового слоя на каждый call-site.
- Схема `board.db` не меняется; новых CLI-команд и exit-кодов нет.
- Новая зависимость не нужна.

## 9. Совместимость с 2a/2b

- **`board.db`:** остаётся v7; новых колонок/индексов нет; миграции 2c не
  добавляют.
- **`card.json`:** `version=1`; complete-записи 2a/2b читаются без миграции;
  pending — новая допустимая запись; существующие поля и их смысл не меняются.
- **Откат на 2b (OQ7, вариант a):** pending по §9.2 пишется до сессии и может
  не иметь `sessionId`; 2b-валидатор требует непустой `sessionId` у любой
  записи, поэтому карточка с таким pending не читается бинарём 2b
  (`invalid_checkpoint`). Откат только live-гейта оставляет 2c-reader и этого
  ограничения не имеет; полный откат на бинарь 2b требует отсутствия
  unresolved pending-карточек (завершить/сбросить их до отката).
- **`team.json`:** старые файлы без `appliedUsageKeys` читаются как пустые;
  битое значение — `invalid_checkpoint`; `awaitingSpec` и остальные поля не
  регрессируют.
- **Exit codes:** §7.5 2b SPEC не меняется; cost-stop остаётся exit 1,
  внутренний `blocked` — 2, `awaiting_spec` — 2.
- **`flow=session`:** не получает `stack_run`/`card.json`; prompt/gate/merge/
  accept прежние.
- **`--board`/`--board-graph`:** read-only и формат вывода не меняются;
  `--board` не показывает стоимость.
- **`deus.json`, `.opencode/**`, V1, дизайн-документы, архивы 2a/2b:** не
  меняются.
- **`spec-ready`:** для `stack_run=null` остаётся phase 1 status-only; для
  stack — approval/hash/phase planning, без модели/сессии/расхода.

## 10. Деградация и откат

| Ситуация | Поведение |
|---|---|
| Pending после падения | unknown, не `$0`; новый ключ на retry; с `--max-cost` новая paid-сессия не стартует; без cap прогон может продолжиться с `costKnown=false` |
| Complete в card, team не применён | resume/новый run применяет delta один раз; повторный resume — no-op |
| Team уже применён | ключ пропускается; сумма не меняется |
| Расхождение card/team по applied-ключу | не пересчитывать молча; остановка с понятной ошибкой; card остаётся audit-evidence |
| `team.json` не удалось записать | ошибка прогона видна; card ledger durable; следующая сверка идемпотентна; ложного `costKnown=true` нет |
| `team.json` битый/невалидный `appliedUsageKeys` | `invalid_checkpoint` до новой сессии; ручное восстановление, без молчаливого сброса |
| Unknown/pending при cap | cost-stop exit 1; новые paid-сессии запрещены; resume без новых сессий разрешён; cap можно снять явно `--no-max-cost`, registry-бюджеты остаются |
| Preflight неизвестной модели/цены при cap | ошибка до claim; board/worktree/card не мутируют; стоимость не появляется |
| Отказ live-гейта | новые stack-карточки `invalid_input`; существующие stack-карточки останавливаются до claim/сессии; `stack_run`/ledger/board сохраняются |
| Live smoke упал/прерван | blocked/interrupted по существующим правилам; evidence и потраченный бюджет видны; retry в рамках бюджета; ложного `done`/live evidence нет |
| Полный откат на 2b | board v7 и complete-записи совместимы; pending без `sessionId` под 2b — `invalid_checkpoint` (OQ7 a); сначала завершить/сбросить unresolved pending-карточки; альтернатива — откат только live-гейта с сохранением 2c-reader |

### 10.1. Как вернуть live-гейт

1. Вернуть CLI-запрет `--board-flow stack|stack_strict` для `add`/`set-flow`.
2. Перестать передавать stack runtime в `--team-run`; существующая 2b-проверка
   `flow=stack disabled in this build` остановит stack-карточку до claim.
3. Не удалять `.deus/runs/**`, `card.json`, `team.json`, `stack_run`; это
   evidence и вход для resume после восстановления.
4. После возврата гейта новые траты невозможны; `--board-task cancel`/
   `retry`/`reset-stack` продолжают работать по правилам 2b.

## 11. Критерии приёмки

Каждый пункт проверяется тестом/командой, а не «на глаз». A1–A10 — обязательные
пункты 2c, A11 — общие проверки, A12 — regression 2b, A13 — инвариант схемы.

| ID | Что проверяем | Трассировка | Проверка |
|---|---|---|---|
| A1 | pending до сессии, complete после; ключ/поля; team delta+key | §11.5 п.1, §9.2 | `card-stack.test.ts`: новый тест «reserves a pending usage key before the session and completes it»; fake executor на входе сессии видит `state=pending`, `cost` отсутствует, `costKnown=false`, ключ `${stackRun}/${taskId}/${n}`; после — `state=complete`, `sessionId`, `cost`/`costKnown`; `team.json.summary` содержит delta и ключ |
| A2 | Падение card→team: ровно один раз | §11.5 п.2, §9.2 п.6 | `team.test.ts`: fault-injection «applies a completed card entry exactly once after a crash before team.json»; сбой записи team после complete, resume; delta/ключ один раз; второй resume без изменений |
| A3 | Падение после team: без удвоения | §11.5 п.2, §9.2 п.7 | `team.test.ts`: фикстура `team.json` с ключом и matching card; resume; `summary.cost`/`agentUsage` не меняются, ключ не дублируется |
| A4 | Новый run поднимает прошлый ledger; cap видит его | §11.5 п.3, §9.4 | `team.test.ts`: «raises the prior card ledger before a session and enforces --max-cost»; card с прошлым known usage ≥ cap, новый run, executor не вызван; `summary`/`agentUsage` содержат прошлое один раз; повторный запуск не удваивает |
| A5 | unknown/pending/known-zero | §11.5 п.4, §9.1 | `card-stack.test.ts`/`team.test.ts`: unknown cost → `summary.costKnown=false`, не `0`; pending после падения → false; `--max-cost` → нет сессии, cost-stop exit 1; free-модель → `cost=0`, `costKnown=true` |
| A6 | per-agent budget, preflight ролей, auto-lead | §11.5 п.5, §9.4 | `card-stack.test.ts`/`team.test.ts`: `maxSteps`/`maxCost` блокируют до сессии; unknown model price с cap — ошибка до claim, без мутаций; card override → paid, local — только без override; auto-lead только в `leadCost` |
| A7 | Совместимость `team.json` | §11.5 п.6, §10 | `team.test.ts`: старый `team.json` без `appliedUsageKeys` читается; битое значение → `invalid_checkpoint`; `summary.awaitingSpec` не регрессирует |
| A8 | Live CLI `stack\|stack_strict` | §11.1 (2c), §3.2, §7.4 | `cli-board.test.ts`/`cli-team.test.ts`: `add --board-flow stack/stack_strict` создаёт нужный `flow`; `set-flow` из `backlog`; invalid → exit 1; `flow=session` не меняется; `--team-run` stack не даёт `invalid_input`/`cost_not_ready`; с `--max-cost` срабатывает preflight |
| A9 | Финальный C16 и docs delta | §11.6 (2c) | `grep -n "C16" -A 100 SYSTEM_INVARIANTS.md`: есть flow/`stack_run`, `card-checkpoint`, hash guard, resume matrix, cost reconciliation, `appliedUsageKeys`, per-agent budget, live flow, external merge/accept; нет утверждений, что 2c не реализован; `src/v2/README.md`/help не обещают «2c выключен» |
| A10 | Live smoke: две карточки, бюджет $0.5 — порог остановки, без deferral | §11.6 (2c), §3.5, §13 (OQ1–OQ5) | После явного текстового `ok` пользователя: live smoke на scratch git-репозитории в `/tmp/opencode`; общий бюджет $0.5 (USD) — порог остановки, а не гарантированный жёсткий потолок: новая платная сессия не стартует при известной трате ≥ $0.5, фактическая сумма может превысить порог не более чем на одну сессию; математическая гарантия `≤ $0.5` не требуется; неизвестная цена — отказ до сессии; карточка 1 `flow=stack` без вопросов → auto-approval → `done`; карточка 2 `flow=stack_strict`/`flow=stack` с вопросами → `awaiting_spec` → `spec-ready` → resume → `done`; evidence: раздел в `.context/code-verification-report-board-phase2c.md` + redacted лог `.context/live-smoke-phase2c.log` с полями §7.6; `jq` проверяет `card.json.usage`, `summary.cost/costKnown`, `appliedUsageKeys`, фактическую сумму (known/unknown) и стоимость каждой сессии, отсутствие скрытого второго `team.json`; `--board` финальный `done`; нет секретов; explicit deferral не принимается |
| A11 | Общие проверки | §11.6 (2a/2b/2c) | `npm run typecheck` exit 0; `npm test` exit 0; `git diff --check` exit 0; unit/CLI-тесты не создают `.deus` у read-only команд и не делают платных вызовов |
| A12 | 2b-инварианты сохранены | §3.5, §11.3 (2b), §11.4 (2b), §11.7 | targeted `team/card-stack/cli-board/cli-team/card-checkpoint/card-lock/board` тесты: полный путь, sequential 2/8 карточек, lock probe `bothWin=0`/`torn=0`, hash guard, resume both paths, cancel, external merge/accept, isolation, `flow=session` regression |
| A13 | Схема доски не менялась | §10, non-goals | `board.test.ts` v7 migration/reopen; `git diff` не добавляет колонок/индексов; `PRAGMA user_version=7` |

Общие команды:

```bash
npm run typecheck
npm test
git diff --check
node --import tsx --test src/__tests__/v2/{team,card-stack,cli-board,cli-team,card-checkpoint,card-lock,board}.test.ts
```

## 12. Риски

| Риск | Что сломается | Мера |
|---|---|---|
| Потеря delta между card и team | Стоимость не учтена или учтена дважды | `appliedUsageKeys`, повторная сверка, fault-injection A2/A3 |
| Двойной счёт при новом run | `summary.cost`/`agentUsage` включают прошлое дважды | Импорт прошлого ledger до сессии, exactly-once в новом файле, A4 |
| Липкий unknown | Транзиентный pending навсегда оставляет `costKnown=false` | Пересчёт knownness; pending не applied; A5 |
| Обход cap новым run | Retry/новый run не видит прошлую трату | Подъём ledger до первой сессии, cap по агрегату, A4 |
| Pending без `sessionId` | Несовместимость с 2b при полном откате | OQ7 a: откат гейта без отката 2c-reader; полный откат — только без unresolved pending |
| Per-agent budget по неполному usage | Роль превышает лимит или блокируется ложно | Сверка ledger до preflight, unknown fail-closed, A6 |
| Reconciliation затирает cancel/usage | Потеря evidence отмены | Card lock/CAS, append-only, re-read при cancel, 2b cancel tests |
| Битый `team.json` | NaN/ложный cap или потеря ключей | Optional-поле, `invalid_checkpoint`, атомарная запись, A7 |
| Live CLI включён раньше cost-гейта | Живой mini-stack без cap | S6 только после A1–A7; live smoke с бюджетом $0.5 (порог остановки) |
| Live cost overrun | Трата выше ожидаемой, включая перелёт одной сессии сверх порога | $0.5 — порог остановки: новые платные сессии не стартуют после достижения порога; `--max-cost`, per-agent caps, cost-stop; evidence фиксирует фактическую сумму (known/unknown) и стоимость каждой сессии; явное подтверждение. Жёсткий потолок не обещается |
| Секреты в live evidence | Утечка токенов/env | Evidence contract §7.6, grep/ревью, не выводить payload |
| Live smoke неоднозначен | Непонятно, что считать доказательством | Две карточки и evidence-контракт §7.6 (OQ3/OQ4); C16 не заявляет больше, чем проверено |
| Scope creep в conductor/missions/UI | 2c расползается | Non-goals §5; трассировка только к §9/§11.5/§11.6/§3.5 |

## 13. Решения по открытым вопросам (2026-12-08)

Пользователь подтвердил SPEC и закрыл OQ1–OQ7. Вопросов к пользователю больше
нет; эти решения обязательны для 2c и не переоткрываются.

### OQ1. Бюджет live smoke — $0.5 как порог остановки, отдельный scratch-репозиторий

- Общий бюджет live smoke: **$0.5 (USD) — порог остановки (stop threshold), а
  не гарантированный жёсткий потолок**; он покрывает все сессии и retry в
  рамках smoke. Новая платная сессия не стартует, когда известная трата
  достигла/превысила $0.5; фактическая трата может превысить порог не более
  чем на одну сессию.
- Evidence фиксирует фактическую сумму (known/unknown) и стоимость каждой
  сессии, включая возможный перелёт одной сессии. Pre-session estimate,
  provider-side limit или иной механизм жёсткого потолка не добавляется.
- Per-agent caps из registry остаются.
- Модели/провайдер — по stack-профилю registry; при неизвестной цене — отказ
  до сессии.
- Полигон — отдельный scratch git-репозиторий в `/tmp/opencode` (вне рабочего
  дерева deus), чтобы smoke-карточки не мержились в deus.
- **Следствие:** §7.6/A10/L10 фиксируют этот бюджет как порог остановки и
  полигон; расширение — только новое решение пользователя.

### OQ2. Подтверждение live-запуска — явный текстовый ok в чате

- Подтверждает пользователь в чате явным текстовым `ok`; нового CLI-флага или
  команды нет.
- **Следствие:** live smoke не стартует без этого ok; CLI-поверхность не
  расширяется.

### OQ3. Покрытие live smoke — две карточки

- (1) `flow=stack` без вопросов: auto-approval → … → `done`.
- (2) `flow=stack_strict` или `flow=stack` с вопросами: `awaiting_spec` →
  `spec-ready` → resume → … → `done`.
- Обе карточки идут в общем бюджете $0.5.
- **Следствие:** A10 требует обе карточки как evidence одного live smoke.

### OQ4. Live evidence — раздел финального отчёта + redacted лог

- Раздел в финальном `.context/code-verification-report-board-phase2c.md`.
- Redacted лог команд `.context/live-smoke-phase2c.log` — без токенов, env и
  payload.
- Пишет verifier.
- **Следствие:** §7.6 фиксирует ровно эти два файла; отдельного live-отчёта
  нет.

### OQ5. Жёсткий гейт — без explicit deferral

- 2c закрывается только живым прогоном; explicit deferral не принимается.
- **Следствие:** A10 — обязательный live-пункт; без smoke 2c не закрывается,
  C16 не заявляет live evidence.

### OQ6. Runtime kill switch — не добавляется

- Runtime kill switch не добавляется.
- Откат live flow = вернуть CLI-гейт и перестать передавать stack runtime;
  2c-reader остаётся.
- **Следствие:** §10.1 и L9 описывают только этот откат; новых env/config и
  флагов нет.

### OQ7. Полный откат и pending-совместимость — вариант (a)

- Откат live-гейта оставляет 2c-reader.
- Полный откат на бинарь 2b требует отсутствия unresolved pending-карточек:
  pending без `sessionId` под 2b — `invalid_checkpoint`; такие карточки
  завершаются или сбрасываются до отката, либо остаётся 2c-reader.
- **Следствие:** §9 и §10 фиксируют это ограничение; pending-контракт §9.2 не
  меняется (вариант b отклонён).

## 14. Что этот SPEC не делает

- Не содержит карточек реализации, файлов, зависимостей и порядка работ — это
  работа planner.
- Не содержит открытых вопросов: OQ1–OQ7 решены (см. §13), статус
  `active — confirmed`.
- Не меняет код, тесты, `tasks/**`, `deus.json`, `.opencode/**`, `src/**`.
- Не переоткрывает Q1–Q5 и не ослабляет gate/merge/accept.
