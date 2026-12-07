# SPEC: карточка-мини-стек (phase 2)

> Task: 2026-12-07-board-phase2
> Status: confirmed
> Подтверждено пользователем 2026-12-07, активный этап 2a
> Дата: 2026-12-07
> Базовая линия: HEAD `9e1a07c` (phase 1 archived)
> Проект: deus V2 runner (`src/v2`)
> Связанные документы: `tasks/2026-12-07-board-phase1/SPEC.md`,
> `tasks/2026-12-07-board-phase1/PLAN.md` (раздел «Deferred: phase 2»),
> `DESIGN-BOARD-IDEAS.md` §5.3, `SYSTEM_INVARIANTS.md` C3/C5/C15,
> `src/v2/README.md`, `.context/plan-review-report.md`,
> `.context/plan-review-report-2.md`, `.context/plan-review-report-3.md`.
> Решение о scope: phase 2 — отдельная задача после закрытой phase 1. Этот
> документ не переоткрывает Q1/Q3/Q4/Q5, подтверждённые до phase 1, и не
> откатывает P7 phase 1.

## 1. Проблема и цель

### 1.1. Проблема

Доска уже умеет вести карточки, граф зависимостей, человеческие заметки и
ручную паузу `awaiting_spec`. Но карточка доски по-прежнему означает **одну
executor-сессию**: `runTask` делает claim, worktree, один prompt, gate, commit,
merge, submit и accept. Если идее нужна спека, план и внутренние карточки,
человек вынужден либо запускать отдельный `--pipeline stack` в корне проекта,
либо вести спеку вручную и возвращать карточку через `spec-ready`.

Разрыв:

- stack умеет `discover → approval → planning → plan_review → implementing`, но
  живёт в одном корневом прогоне, пишет `SPEC.md`/`PLAN.md` в корень worktree и
  не знает про доску;
- доска знает про карточки и паузу, но не умеет запускать внутри карточки
  stack-фазы, хранить `card.json`, привязывать `stack_run` и продолжать
  вложенный прогон после падения;
- `spec-ready` phase 1 сознательно status-only: он не читает SPEC, не считает
  hash и не создаёт approval. Это правильно для ручной паузы, но недостаточно
  для карточки, которую ведёт мини-стек.

Если не делать phase 2, каждая идея с mini-stack снова будет требовать ручного
переноса SPEC/PLAN, а стоимость вложенных сессий и resume останутся вне доски.

### 1.2. Цель

Сделать opt-in карточку-мини-стек:

- `flow=session` — существующая карточка, поведение не меняется;
- `flow=stack` — discover, auto-approval при пустых вопросах, planning,
  plan_review, implementing внутренних карточек; при вопросах — пауза
  `awaiting_spec`;
- `flow=stack_strict` — то же, но пауза после discover всегда, без
  auto-approval;
- durable checkpoint `card.json` в `.deus/runs/<stackRun>/<taskId>/`, hash SPEC и
  PLAN, cross-run resume;
- стоимость всех вложенных сессий учитывается в ledger карточки и агрегате
  `team.json` без потери и двойного счёта;
- внешний commit/merge/post-merge gate/submit/accept остаются прежними.

### 1.3. Толкование Q4 (подтверждено 2026-12-07)

Мини-стек доводит карточку **до готовых внутренних карточек**: SPEC утверждён,
PLAN принят, внутренние карточки реализованы, проверены gate/verifier и
закрыты, включая внутренний `closing`/docs. Commit, merge, post-merge gate,
`submit` и `accept` выполняет внешний team-путь, как сегодня. Мини-стек не
делает внутренний merge, не принимает карточку и не вызывает `accept`.

## 2. Текущее поведение (факты)

Все факты ниже проверены чтением кода на HEAD `9e1a07c`.

| Факт | Где | Статус |
|---|---|---|
| Доска: `backlog, claimed, running, review, done, blocked, cancelled, awaiting_spec`; схема v6 | `board.ts:14-22`, `store.ts:13`, `store.ts:39-42` | ПОДТВЕРЖДЕНО |
| `flow`, `stack_run`, `card.json`, `card-stack.ts` отсутствуют | `store.ts`, `board.ts`, `team.ts`, `cli.ts`; grep по `src/v2` | ПОДТВЕРЖДЕНО |
| `awaitSpec` phase 1 принимает только `backlog`; `markSpecReady` не читает файл и не считает hash | `board.ts:858-910` | ПОДТВЕРЖДЕНО |
| `spec-ready`/`await-spec` в CLI сначала читают доску read-only, не создают `.deus` | `cli.ts:1565-1596` | ПОДТВЕРЖДЕНО |
| Stack: фазы `discover, awaiting_spec, planning, plan_review, implementing, verifying, replanning, closing`; approval/hash в `run.json` | `stack.ts:123-150`, `stack.ts:1775-1810` | ПОДТВЕРЖДЕНО |
| Stack читает `SPEC.md` из `state.workDir` и пишет `SPEC.md`/`PLAN.md` в worktree | `stack.ts:53`, `stack.ts:836-878`, `stack.ts:880-899` | ПОДТВЕРЖДЕНО |
| Team `runTask`: claim, worktree, одна executor-сессия, gate, commit, merge, submit/accept | `team.ts:564-1057` | ПОДТВЕРЖДЕНО |
| `start` пишет `execution_ref = <runId>/<taskId>`; `running` без lease; recovery переводит runner-owned `running` в `blocked` | `board.ts:623-649`, `team.ts:1064-1104` | ПОДТВЕРЖДЕНО |
| `team.json` хранит `summary.awaitingSpec`; старые файлы без поля читаются как 0; битое значение — `invalid_checkpoint` | `team-state.ts:31-46`, `team-state.ts:137-146` | ПОДТВЕРЖДЕНО |
| `teamExitCode`: 0 — всё влито; 2 — review/blocked/waiting/interrupted/awaiting_spec; 1 — ошибки и cost cap | `team.ts:150-163` | ПОДТВЕРЖДЕНО |
| Стоимость team: `budget`, `agentUsage`, unknown не равен нулю; `--max-cost` проверяется до новой сессии | `team.ts:1396-1432`, `team.ts:1610-1613`, README «Модель и стоимость» | ПОДТВЕРЖДЕНО |
| Stack роли: `architect, planner, reviewer, implementer, verifier` + optional `implementer-local`; preflight моделей до сессий | `roles.ts:6-59`, `cli.ts:2306-2345` | ПОДТВЕРЖДЕНО |
| `--board`/`--board-graph` read-only и не мигрируют v5/v6 | `cli.ts:1224-1235`, README «Граф» | ПОДТВЕРЖДЕНО |
| Внешний merge/accept — единственный путь в `done`; gate после merge обязателен | `team.ts:891-1057`, README «Команда» | ПОДТВЕРЖДЕНО |

Непроверенное:

- `ГИПОТЕЗА`: существующий `runStack` можно переиспользовать для карточки с
  другим `workDir`/каталогом SPEC без изменения его публичного контракта. Это
  решение планировщика; SPEC фиксирует только поведение, не способ рефакторинга.
- `ГИПОТЕЗА`: `better-sqlite3` позволяет выполнить rebuild `board_tasks` с
  новыми CHECK-колонками той же транзакцией, что и phase 1. Это уже
  подтверждено для v5→v6 в phase 1; для v6→v7 проверяется тестом.

## 3. Scope phase 2

### 3.1. Входит в phase 2

1. **Flow карточки.** `flow` — `session | stack | stack_strict`; `session` —
   default для всех существующих и новых карточек. `flow` задаётся при `add`;
   меняется только по правилам Q3 (см. §12).
2. **Схема v7.** `flow` и `stack_run` в `board_tasks`, миграция v6→v7,
   идемпотентность, read-only v6.
3. **Checkpoint.** `card.json`, `SPEC.md`, `PLAN.md`, `plan.json`,
   `questions.md`, attempt-артефакты в
   `.deus/runs/<stackRun>/<taskId>/`; `card.json` — единственный source of truth
   фазы и approval.
4. **Discover и approval.** `flow=stack`: пустые вопросы — auto-approval в том
   же прогоне; непустые — `awaiting_spec`. `flow=stack_strict`: пауза всегда.
5. **Planning и plan review.** Planner 1–8 карточек, один plan rework, review
   pass, PLAN hash; внутренние карточки не параллелятся.
6. **Implementing, verifying, closing.** Внутренние карточки выполняются
   последовательно в одном worktree карточки доски; gate/verifier/close — как в
   stack; один card rework и один card plan rework.
7. **Внешний merge/accept.** После успешного mini-stack внешний team делает
   commit, merge, post-merge gate, submit и accept. `done` по-прежнему только
   после `verification.status=passed` и post-merge gate.
8. **Resume.** Same-run и cross-run resume по `stack_run`; восстановление после
   падения между `card.json`, статусом доски и `team.json`.
9. **Стоимость.** Ledger `card.json`, агрегат `team.json`, `agentUsage`,
   exactly-once reconciliation, fail-closed unknown, preflight ролей.
10. **Видимость.** `--board` показывает flow, stack-фазу, `stack_run`, путь к
    SPEC и команду `spec-ready` только для stack-карточек; read-only.
11. **Документация и инварианты.** README, CLI help, `SYSTEM_INVARIANTS.md` C16.

### 3.2. Подтверждённое разбиение на под-фазы (Q1)

Phase 2 объективно больше phase 1: схема, checkpoint, stack-интеграция, merge,
resume, cost. Пользователь подтвердил три mergeable этапа:

| Этап | Содержание | Выход |
|---|---|---|
| **2a — durability + planning** | v7, `flow`, `stack_run`, `card-checkpoint`, `card.json`, discover/approval/hash, planning/plan_review, pause/resume, cross-run lookup, CLI `set-flow` | Карточка доходит до принятого PLAN; implementing ещё нет |
| **2b — implementing + external merge** | Внутренние карточки, gate/verifier/close, Q5-модели, внешний commit/merge/submit/accept, изоляция провала | Карточка доходит до `review`/`done` через прежний внешний путь |
| **2c — cost + live evidence** | Ledger/reconciliation, per-agent budget, unknown/cap, live smoke, документация, финальные инварианты | Phase 2 можно включать на живой доске |

**Первый активный scope — 2a.** Только 2a планируется и реализуется сейчас.
2b и 2c получают отдельные `PLAN.md` после verify предыдущего этапа; этот SPEC
задаёт их границы, но не является планом их реализации.

`flow=stack|stack_strict` для живых платных прогонов выключен до прохождения
cost-гейта 2c: CLI отклоняет создание такой карточки и `set-flow` в stack-режим
с `invalid_input`. Внутренние тесты 2a могут включать feature-флаг напрямую и
создавать stack-карточки через `Board` API. Это не откладывает phase 2 и не
даёт запустить недоделанный mini-stack на живой доске.

### 3.3. Что явно не входит в scope phase 2

- conductor, миссии, mission contract, Steward, drift-лог;
- визуальный UI/холст, mermaid-редактор, Electron;
- V1 DAG (`src/dag/`) и `DAGEngine`;
- DAG-фичи вне доски: параллельные change-задачи в одном worktree,
  неограниченный fan-out, per-card branch/merge;
- параллельные внутренние карточки mini-stack (только последовательно);
- автоматический `accept`, ослабление gate, auto-merge внутренних карточек;
- шаг 4 из `DESIGN-BOARD-IDEAS.md` (финальный gate после N merge);
- изменение `deus.json`, `.opencode/**`, V1 и дизайн-документов;
- живой paid-прогон без явного бюджета/подтверждения.

### 3.4. Границы 2a и Definition of Done

**2a должно работать:**

1. **Схема v7.** `flow` и `stack_run` в `board_tasks`; миграция v6→v7 (и
   v5/v4→v7 через v6), идемпотентность, read-only v6; существующие карточки
   получают `flow=session`, `stack_run=NULL`.
2. **Flow.** `flow=session|stack|stack_strict` в модели/Board API; `session` —
   default; `--board-task set-flow` только из `backlog`, при `stack_run=NULL` и
   отсутствии `card.json`; live-CLI `stack`/`stack_strict` отклоняется до 2c.
3. **Checkpoint.** `card-checkpoint` + `card.json` в
   `.deus/runs/<stackRun>/<taskId>/`; атомарная запись; начальный checkpoint
   `phase=discover` до первой paid-сессии; валидация `taskId`/`stackRun`/version.
4. **Discover/approval/hash.** `flow=stack` + пустые вопросы — auto-approval;
   вопросы или `stack_strict` — `awaiting_spec`; `spec-ready` stack-карточки
   делает confirm Status, SHA-256, approval и `phase=planning`; `spec-ready`
   обычной карточки остаётся phase-1 status-only.
5. **Planning/plan review.** Planner 1–8 карточек, один plan rework, PLAN hash,
   review pass; implementing не запускается.
6. **Pause/resume/cross-run.** `attachStackRun` только для stack-flow и только
   при `NULL`; гибридный recovery; `retry` сохраняет `stack_run`; новый
   `--team-run` использует старый `stack_run`; `reset-stack` для случая
   «checkpoint потерян/битый, approval/usage уже есть».
7. **CLI 2a.** `--board-task add`/`set-flow`/`spec-ready`/`retry`/`reset-stack`;
   `--board` read-only показывает flow/stack-фазу/`stack_run`/SPEC и
   `approve:` для stack-карточки; `--board-graph` не ломается на v7.
8. **Проверки 2a.** Пункты §11.1, §11.2, §11.3 с пометкой `(2a)`, planning/
   regression в §11.4, пункты §11.6 с пометкой `(2a)`; `npm run typecheck` и
   полный `npm test` — зелёные; live paid-прогон не требуется.

**2a явно не включает:**

- `implementing`, `verifying`, `closing`, внутренние карточки, внутренний
  gate/verifier;
- внешний `commit`/`merge`/post-merge gate/`submit`/`accept` для stack-карточки
  (эти пункты остаются phase 1-путём для `flow=session`);
- полную cost reconciliation `card.json` ↔ `team.json`, `appliedUsageKeys`,
  per-agent budget mini-stack, live evidence — это 2c;
- включение `flow=stack|stack_strict` в CLI для живых платных прогонов;
- финальный `SYSTEM_INVARIANTS.md` C16 и live smoke — это 2c.

**Definition of Done 2a:** 2a можно считать готовым, когда все пункты §11 с
пометкой `(2a)` прошли, feature-флаг остаётся выключенным для живых прогонов,
а `flow=session` регрессионно не изменился. 2b начинается только после verify
2a; 2c — после verify 2b.

## 4. Non-goals

- Не делать mini-stack обязательным для всех карточек.
- Не переносить `SPEC.md`/`PLAN.md` карточки в корень проекта и не смешивать с
  корневым `--pipeline stack`.
- Не хранить `spec_hash` на доске: hash живёт в `card.json`; `Board` не читает
  `card.json`.
- Не добавлять второй writer статусов доски: `Board` остаётся единственным
  писателем `board.db`, `card-checkpoint` — единственным писателем `card.json`.
- Не менять phase 1-поведение `spec-ready` для карточки без `stack_run`.
- Не делать `awaiting_spec` доски и stack-фазу одним полем.
- Не вводить auto-accept, auto-merge, per-card merge и параллельные внутренние
  карточки.
- Не добавлять в `--board-graph` обязательные поля `flow`/`stack_run`; граф
  phase 1 остаётся совместимым.
- Не менять старые `run.json`/`team.json` backward-incompatibly.

## 5. Сценарии

### S1. Обычная карточка без flow

1. `--board-task add` без `--board-flow`; карточка получает `flow=session`,
   `stack_run=null`.
2. `--team-run` работает как сегодня: claim, worktree, одна executor-сессия,
   gate, commit, merge, submit, accept.
3. `card.json` не создаётся, `flow` не влияет на ready-предикат, стоимость и
   `team.json` не меняются.
4. `await-spec`/`spec-ready` работают по phase 1: ручная пауза, status-only
   `spec-ready`, без файла/hash/approval.

### S2. `flow=stack` без вопросов (auto-approval)

1. Карточка создана с `--board-flow stack`; `stack_run` пока null.
2. `--team-run` берёт карточку, делает claim/worktree/start, выбирает
   `stackRun = task.stackRun ?? runId` и при null привязывает `stack_run` к доске.
3. Runner пишет начальный `card.json` (`phase=discover`, `status=running`) до
   первой платной сессии, затем запускает `architect`.
4. `questions=[]`: runner переписывает `Status:` в SPEC на `confirmed`, считает
   SHA-256 точных байтов, пишет approval/hash и `phase=planning` в `card.json`.
   Доска остаётся `running`, пауза не создаётся.
5. В том же прогоне идут planning, plan_review, implementing внутренних
   карточек, verifying, closing. Внешний team по завершении делает commit,
   merge, post-merge gate, submit и accept.
6. Повторный `--resume` не повторяет завершённый discover, не пересчитывает
   approval и не создаёт второй `card.json`.

### S3. `flow=stack` с вопросами (`awaiting_spec`)

1. Discover вернул непустые `questions`.
2. Runner пишет `card.json` `phase=awaiting_spec`, `status=waiting`, SPEC/hash и
   вопросы; затем переводит доску в `awaiting_spec` с `claimToken`/`stackRun`,
   очищая claim/lease/execution_ref. Платная planning-сессия не запускается.
3. `--team-run` завершается exit 2; `team.json.status=waiting`,
   `summary.awaitingSpec` учитывает карточку; она не входит в `waiting`.
4. `--board` показывает `flow=stack`, `stack=awaiting_spec`, путь к SPEC и
   команду `spec-ready`; read-only.
5. Человек правит SPEC и выполняет `--board-task spec-ready`. Команда проверяет
   `card.json` и `stack_run`, переписывает `Status: confirmed`, считает hash,
   пишет approval и `phase=planning`, затем переводит доску в `backlog`.
   Модель/сессия/расход не появляются; `attempt` не меняется.
6. Следующий `--team-run` (новый `runId` или `--resume` старого) продолжает с
   planning по сохранённому `stack_run`, discover не повторяется.

### S4. `flow=stack_strict`

1. Discover всегда завершается паузой, даже если `questions=[]`.
2. Approval появляется только после `spec-ready`; auto-approval запрещён.
3. После `spec-ready` путь тот же, что S3 шаг 6.
4. В `card.json` `approval.mode="human"`; в `flow=stack` с непустыми вопросами —
   тоже `human`; auto-approval — `auto`.

### S5. Resume после падения в одном run

1. Процесс убит во время discover/planning/implementing.
2. Board recovery переводит runner-owned `running` в `blocked`; `retry`
   возвращает в `backlog`, сохраняя `flow` и `stack_run`.
3. Следующий `--team-run --resume <runId>` (или новый run с тем же
   `stack_run`) читает `card.json`, проверяет hash и продолжает с последней
   durable-фазы.
4. Падение между `card.json` и `board.awaitSpec` не оставляет карточку в
   `running`: следующий прогон идемпотентно парковывает её, если checkpoint
   `phase=awaiting_spec` без approval.
5. Падение между approval в `card.json` и `spec-ready` доски не теряет
   approval: повторный `spec-ready` идемпотентен.
6. Падение после сессии до записи `team.json` не теряет стоимость: ledger
   карточки уже durable, reconciliation добавит дельту один раз.

### S6. Cross-run resume (новый team run)

1. Карточка была запаркована/заблокирована в run `A`; `stack_run=A`.
2. Запускается новый `--team-run` с `runId=B` без `--resume`.
3. Runner видит `task.stackRun=A`, использует каталог
   `.deus/runs/A/<taskId>/`, не привязывает `stack_run=B` и не создаёт второй
   checkpoint.
4. `card.json` содержит `attempt`/worktree прошлой попытки. Если worktree ещё
   существует и совпадает, мини-стек продолжает с `currentCard`; если worktree
   потерян или attempt другой, implementing начинается с карточки 1, но
   утверждённые SPEC/PLAN и ledger сохраняются. Discover/planning не
   повторяются.
5. `team.json` нового run получает ledger через reconciliation; `--max-cost`
   видит уже потраченное и не позволяет обойти cap новым запуском.

### S7. Возврат на доску

1. После успешного mini-stack карточка остаётся `running`, пока внешний team
   делает commit/merge/post-merge gate.
2. Успех: `submit(passed)` → `review` → `accept` → `done`; `card.json`
   `status=succeeded`, `phase=closing`.
3. Merge/post-gate упал: `review` или `blocked`; `card.json` остаётся
   `succeeded` как evidence, но в `done` карточка не попадает. `--board`
   показывает stack-фазу, branch/worktree и причину; `retry` начинает новую
   внешнюю попытку по правилу S6 п. 4.
4. Внутренний gate/verifier упал: `card.json status=blocked`, доска `blocked`,
   внешний merge не запускается; `retry` продолжает/перезапускает внутреннюю
   реализацию по checkpoint.
5. `cancel` на любом статусе: доска `cancelled`, `card.json status=cancelled`;
   runner не создаёт новые сессии и не мержит; `stack_run` остаётся для аудита.

### S8. Ошибки и деградация

- Нет доски: `--board`, `--board-graph` — «board: not created yet», exit 0;
  `--board-task` — `not_found`, exit 1, `.deus` не создаётся.
- Нет `card.json` при `stack_run=null`: штатный старт discover.
- `stack_run` set, `card.json` отсутствует: по Q2 — безопасный
  auto-rediscover только при отсутствии approval/платных артефактов, иначе
  `blocked` + explicit reset.
- `card.json` битый/несовпадает `taskId`/`stackRun`: `invalid_checkpoint`,
  `blocked`, exit 2; новый платный сеанс не запускается.
- SPEC/PLAN изменён после approval: `blocked` до planning, plan_review,
  implementer-сессии, close и внешнего commit/merge; merge не выполняется.
- Модель/агент роли недоступны: ошибка preflight до claim/сессии; карточка не
  меняет статус, стоимость не появляется.
- `--max-cost` и unknown: новые платные сессии запрещены, пока стоимость не
  станет известной или cap не снят явно.
- Process kill: recovery как S5; незавершённая paid-сессия считается unknown,
  не нулём.

## 6. Состояния и переходы

### 6.1. Оси состояния

| Ось | Значения | Владелец |
|---|---|---|
| `board_tasks.status` | `backlog, claimed, running, review, done, blocked, cancelled, awaiting_spec` | `Board` |
| `board_tasks.flow` | `session, stack, stack_strict` | `Board` (создание/`set-flow`) |
| `board_tasks.stack_run` | `NULL` или `run-[A-Za-z0-9]+` | `Board` (`attachStackRun`/`detachStackRun`) |
| `card.json.phase` | `discover, awaiting_spec, planning, plan_review, implementing, verifying, closing` | `card-checkpoint` |
| `card.json.status` | `running, waiting, blocked, failed, interrupted, succeeded, cancelled` | `card-checkpoint` |
| ledger `usage[]` | per-session записи | `card-checkpoint` |
| агрегат `team.json` | `summary`, `agentUsage`, `appliedUsageKeys` | `team` (runner) |

`Board` не читает и не пишет `card.json`. `card-checkpoint` не меняет
`board.db`. `team.ts` оркестрирует оба, но не становится вторым писателем их
файлов.

### 6.2. Матрица `board status × card.json × stack_run`

| Board | `stack_run` | `card.json` | Смысл |
|---|---|---|---|
| `backlog` | `NULL` | нет файла | Обычная карточка или stack ещё не стартовал |
| `backlog` | set | `running/waiting/blocked/failed/interrupted/succeeded` | Ждёт следующего `--team-run`; resume по checkpoint |
| `claimed` | set | `running` (последняя фаза) | Claim взят, worktree/start ещё не завершены |
| `running` | set | `running`, `phase=discover/planning/plan_review/implementing/verifying/closing` | Mini-stack исполняется |
| `running` | set | `succeeded`, `phase=closing` | Внутренний stack готов; внешний commit/merge идёт |
| `awaiting_spec` | `NULL` | нет файла | Ручная пауза phase 1; `spec-ready` status-only |
| `awaiting_spec` | set | `waiting`, `phase=awaiting_spec` | Mini-stack ждёт approval человеком |
| `blocked` | set | `blocked/failed/interrupted` | Внутренняя ошибка или падение; нужен `retry`/reset |
| `blocked` | set | `succeeded` | Внешний merge/post-gate упал после готового stack |
| `review` | set | `succeeded` | Внутренний stack готов; внешний accept ещё не прошёл |
| `done` | set | `succeeded` | Карточка принята; `stack_run` — audit-указатель |
| `cancelled` | set | `cancelled` | Отменена; resume запрещён, `stack_run` — audit |

### 6.3. Разрешённые переходы phase 2

| Из | Действие | В | Кто/событие |
|---|---|---|---|
| `backlog` | `claim` | `claimed` | team |
| `claimed` | `start` | `running` | team; `execution_ref=<teamRun>/<taskId>` |
| `running` | `attachStackRun` | `running` | team, только `flow=stack/strict`, только `stack_run=NULL` |
| `running` | discover + пустые вопросы + `flow=stack` | `running` (card: planning, approval auto) | team; board не меняется |
| `running` | discover + вопросы / `stack_strict` | `awaiting_spec` | team; `card: awaiting_spec/waiting`; clears claim/lease/execution_ref |
| `awaiting_spec` | `spec-ready` (stack) | `backlog` | CLI: checkpoint approval/phase planning → `Board.markSpecReady` |
| `awaiting_spec` | `spec-ready` (session) | `backlog` | phase 1 status-only |
| `running` | `block` | `blocked` | team/gate |
| `blocked` | `retry` | `backlog` | человек/лид; `stack_run` сохраняется |
| `running` | внешний `submit` | `review` | team после commit/merge/post-gate |
| `review` | `accept` | `done` | team/человек; verification passed |
| `review` | `rework` | `backlog` | человек/лид; stack checkpoint сохраняется |
| `backlog/blocked` | `cancel` | `cancelled` | человек/лид; card: cancelled |
| `awaiting_spec` | `cancel` | `cancelled` | человек/лид; card: cancelled |
| `running` | `cancel` | `cancelled` | только владелец claim или лид; runner проверяет на safe boundary |

Phase 1 переходы для `flow=session` не меняются. `await-spec` из `running`
разрешён **только** для stack-карточки с валидным `stack_run` и claim token/лида;
для обычной карточки — по-прежнему `invalid_transition`.

### 6.4. Запрещённые состояния

- `flow=session` + `stack_run != NULL`.
- `flow=stack|stack_strict` + `stack_run=NULL` + `card.json` существует.
- `card.json.stackRun != board.stack_run` или `card.json.taskId != task.id`.
- `card.phase=awaiting_spec` при `card.status != waiting` или board не
  `awaiting_spec` (кроме короткого окна до идемпотентной парковки — окно
  закрывается следующим прогоном, не является durable-состоянием).
- `card.status=waiting` вне `phase=awaiting_spec`.
- `card.status=succeeded` при `phase=discover/awaiting_spec/planning/plan_review`
  (внутренний stack ещё не дошёл до implementing/closing).
- `card.status=running` при board `review/done/cancelled` (кроме окна, которое
  runner обязан закрыть до следующей сессии/merge).
- `board.done` без `card.status=succeeded` для stack-карточки.
- `board.cancelled` + `card.status=running/planning/...` после следующего
  safe boundary.
- `stack_run` изменён с одного непустого значения на другое без
  `detachStackRun`/reset.
- `flow` изменён при `stack_run != NULL` или существующем `card.json`.
- `spec_hash`/`plan_hash` на доске (не добавляются).

## 7. Контракты

### 7.1. Схема `board.db` v7

Рекомендация: **rebuild `board_tasks`**, как phase 1 делала для `awaiting_spec`,
а не additive `ALTER`, потому что `flow` управляет деньгами и сессиями, а
`CHECK` делает запрещённые значения непредставимыми.

```text
board_tasks:
  ... все колонки v6 без изменений ...
  flow       TEXT NOT NULL DEFAULT 'session'
             CHECK(flow IN ('session','stack','stack_strict'))
  stack_run  TEXT NULL
```

- `stack_run` — runId (`run-[A-Za-z0-9]+`), не JSON; версия checkpoint живёт в
  `card.json`.
- `stack_run` не уникален: несколько карточек могут ссылаться на один run
  (каждая на свой `<taskId>`-каталог).
- Новых колонок `spec_hash`, `phase`, `stack_status` нет.
- Индексы v6 пересоздаются; добавляется partial index
  `idx_board_tasks_stack_run ON board_tasks(stack_run) WHERE stack_run IS NOT NULL`.
- `SCHEMA_VERSION = 7`; одна транзакция `BEGIN IMMEDIATE`; `user_version=7`;
  повторное открытие идемпотентно; v5→v7 проходит через v6; v6 read-only
  работает без миграции; version > 7 — понятная ошибка, не молчаливое
  понижение.
- Все существующие строки получают `flow='session'`, `stack_run=NULL`.
- Перед первой миграцией рабочей БД — backup `board.db` (как phase 1).

### 7.2. `card.json` (`.deus/runs/<stackRun>/<taskId>/card.json`)

```json
{
  "version": 1,
  "taskId": "bt-…",
  "stackRun": "run-…",
  "flow": "stack",
  "phase": "awaiting_spec",
  "status": "waiting",
  "attempt": 1,
  "worktree": ".deus/worktrees/t-bt-…-a1-…",
  "spec": { "path": "SPEC.md", "hash": "<sha256>" },
  "questions": ["…"],
  "approval": { "hash": "<sha256>", "approvedAt": "2026-12-07T…", "mode": "human" },
  "plan": { "path": "PLAN.md", "planJsonPath": "plan.json", "hash": "<sha256>" },
  "planRework": 0,
  "planLimitRework": false,
  "currentCard": 0,
  "cardRework": 0,
  "cardPlanRework": 0,
  "gateAttempt": 0,
  "usage": [
    {
      "usageKey": "run-…/bt-…/1",
      "sessionId": "ses_…",
      "role": "architect",
      "agent": "architect",
      "model": "provider/model#variant",
      "attempt": 1,
      "phase": "discover",
      "cost": 0.0123,
      "costKnown": true,
      "state": "complete",
      "recordedAt": "2026-12-07T…"
    }
  ],
  "createdAt": "2026-12-07T…",
  "updatedAt": "2026-12-07T…"
}
```

Правила:

- `spec.path`/`plan.path` относительны каталога карточки; `SPEC.md`/`PLAN.md`
  не пишутся в корень проекта и не попадают в worktree.
- `phase` — только незавершённые фазы; `status` — состояние исполнения.
  `succeeded` означает, что внутренний stack закрыт; `phase` остаётся
  `closing` (Q4 подтвердил внутренний closing/docs).
- `approval` обязателен для `planning/plan_review/implementing/verifying/closing`;
  `planning` без approval — `invalid_checkpoint`.
- `spec.hash == approval.hash`; `plan.hash` соответствует точным байтам
  `PLAN.md`; `plan.json` валиден по `StackPlan`.
- `questions` — до 20 строк, каждая до 2000 символов (как stack).
- `usage` — append-only ledger; `usageKey` уникален в пределах карточки.
- Запись атомарна: `card.json.tmp` → rename; битый файл — `invalid_checkpoint`,
  не «пустой checkpoint».
- `card.json` пишет только `card-checkpoint`; `team.ts`/`card-stack.ts`
  вызывают его API.

### 7.3. Board API phase 2 (контракт, не реализация)

- `CreateTaskInput.flow?: "session"|"stack"|"stack_strict"`; default `session`;
  невалидное значение — `invalid_input`.
- `Board.attachStackRun(taskId, stackRun, claimToken?)`:
  - только `flow=stack|stack_strict`; только после `start` (status `running`);
  - идемпотентен для того же значения; другое непустое — `invalid_transition`;
  - пишет событие `task/stack-attached` в той же транзакции;
  - не меняет board status.
- `Board.detachStackRun(taskId, actor, reason)`:
  - только `backlog`/`blocked`; очищает `stack_run`; событие
    `task/stack-detached`; старый каталог не удаляется.
- `Board.awaitSpec` расширяется:
  - из `backlog` — как phase 1;
  - из `running` — только `flow=stack|strict`, с claim token или лидом, с
    `stackRun`, совпадающим с `stack_run`; очищает claim/lease/execution_ref;
  - из `claimed` — запрещено (сначала `start`/recovery).
- `Board.markSpecReady(taskId, actor, options?: { stackRun?, specHash?,
  approvalMode? })`:
  - из `awaiting_spec` в `backlog`;
  - если `stackRun` передан, он должен совпасть с текущим `stack_run`;
  - `specHash` пишется только в payload события `task/spec-ready` для аудита;
    `Board` не читает `card.json` и не сравнивает байты;
  - точную проверку hash и approval делает CLI/`card-checkpoint` **до** вызова;
  - для `stack_run=null` сигнатура/поведение phase 1 сохраняются.
- `Board.setFlow(taskId, flow)` — только `backlog`, при `stack_run=NULL` и
  отсутствии `card.json`; иначе `invalid_transition`. Не для `flow` с
  `stack_run`/`card.json`.
- `retry` сохраняет `flow`/`stack_run`; `cancel` оставляет `stack_run` для
  аудита; `done` не очищает `stack_run`.

### 7.4. CLI

Добавляется:

```text
deus --board-task add ... [--board-flow session|stack|stack_strict]
deus --board-task set-flow --board-id bt-… --board-flow session|stack|stack_strict
deus --board-task spec-ready --board-id bt-…        # stack-карточка: approval/hash/phase
deus --board-task retry --board-id bt-…             # сохраняет stack_run
deus --board-task reset-stack --board-id bt-…       # hybrid recovery: сброс указателя
```

- `--board-flow` без `--board-task add`/`set-flow` — `invalid_input`.
- `--board-flow` значения вне enum — `invalid_input`, exit 1.
- До 2c `--board-flow stack|stack_strict` в live-CLI отклоняется с
  `invalid_input`; `session` работает всегда. Внутренние тесты 2a используют
  Board API/feature-флаг.
- `--board` для stack-карточки печатает:
  ```text
  bt-… Название (attempt 1) flow=stack stack=awaiting_spec stack_run=run-…
    spec: .deus/runs/run-…/bt-…/SPEC.md
    approve: deus --board-task spec-ready --board-id bt-…
  ```
  Для `flow=session` — прежний вывод, без `spec:`/`stack=`.
  Если `stack_run` set, а `card.json` нет: `stack: missing` и warning, exit 0.
- `--board` остаётся read-only: не мигрирует, не создаёт `.deus`, не пишет
  события.
- `--board-graph` не меняет контракт phase 1; новые поля не обязательны.
- `--team-run` не получает нового режима: stack-поведение выбирается полем
  карточки, а не флагом прогона. `--team-tasks` по-прежнему может явно назвать
  stack-карточку; `awaiting_spec` предупреждает и не берётся.

### 7.5. Exit codes

| Команда/ситуация | Exit |
|---|---|
| `--board-task add/set-flow/spec-ready/retry/reset-stack`, успех | 0 |
| `--board-task` invalid input/transition/checkpoint | 1 |
| `--board`, `--board-graph`, нет доски | 0 |
| `--team-run`: всё `done` или брать нечего | 0 |
| `--team-run`: `review`/`blocked`/`waiting`/`interrupted`/`awaiting_spec` | 2 |
| `--team-run`: инфраструктурная ошибка, ошибка прогона, cost cap | 1 |
| `--team-run`: stack checkpoint битый/несовместимый, но доска жива | 2 (`blocked`, человеку есть что решать) |
| `--team-run`: schema/version/IO-ошибка до старта | 1 |

Внутренний stack не вводит новых exit-кодов. Внутренний `blocked` становится
`board.blocked` и даёт team exit 2; неизвестная стоимость с `--max-cost` даёт
team exit 1, как существующий cost stop.

## 8. Recovery

### 8.1. Порядок старта stack-карточки

До первой платной сессии, в таком порядке:

1. `flow` и feature-флаг проверяются **до** claim/start/attach. `flow=session` не
   получает `stack_run`. Выключенный stack-flow не мутирует доску/worktree.
2. `claim` (CAS), worktree, `start` (`execution_ref=<teamRun>/<taskId>`).
3. `stackRun = task.stackRun ?? teamRunId`.
4. Если `task.stackRun === NULL`: `Board.attachStackRun(taskId, stackRun,
   claimToken)`; при существующем другом значении — ошибка, не перезапись.
5. `card-checkpoint` читает `card.json`. Если его нет: пишет начальный
   `phase=discover`, `status=running`, `stackRun`, `taskId`, `attempt`,
   `worktree` **атомарно** и **до** первой сессии. Если файл есть — валидирует
   `taskId`/`stackRun`/version.
6. Только после этого запускается `architect` (или соответствующая фаза).

Окно «attach без card.json» безопасно: платной сессии ещё не было; следующий
прогон для того же `stack_run` создаёт начальный checkpoint и начинает
discover. Это не повод запускать второй `discover` после уже оплаченного.

### 8.2. Матрица resume

| `stack_run` | checkpoint | Действие |
|---|---|---|
| `NULL` | нет | Новый stack: attach, начальный `card.json`, discover |
| set | нет, approval/usage нет | Auto-rediscover того же `stack_run`; создать начальный checkpoint; без нового attach |
| set | нет, approval/usage есть | `blocked` `invalid_checkpoint`; новый платный сеанс запрещён; нужен explicit reset |
| set | битый/чужой `taskId`/`stackRun` | `blocked` `invalid_checkpoint`; explicit reset |
| set | `phase=awaiting_spec`, approval нет | Идемпотентно `Board.awaitSpec` (из `backlog`/`running` по правилам §7.3); сессии нет |
| set | `phase=awaiting_spec`, approval есть | Approval уже был; `phase=planning` — продолжить planning |
| set | `phase=planning/plan_review` + approval | Проверить SPEC/PLAN hash, продолжить |
| set | `phase=implementing/verifying/closing` | Проверить hash; если worktree/attempt совпадает — с `currentCard`; иначе implementing с карточки 1, approval/plan сохранить |
| set | `status=succeeded` | Внутренний stack готов; если worktree/attempt совпадает — сразу внешний commit/merge; иначе implementing с карточки 1 |
| set | `status=blocked/failed` | `retry` → `backlog`; resume по фазе; при повторной ошибке — `blocked` |
| set | `status=cancelled` | Resume запрещён; только audit |

- `retry` не повторяет discover, если checkpoint уже содержит approval/SPEC.
- `retry` не создаёт второй `card.json`; `stack_run` не меняется.
- Cross-run resume использует `task.stackRun`, а не новый `runId`; новый
  `runId` относится только к worktree/branch/`team.json` текущего запуска.
- **Explicit reset** (Q2: hybrid): `--board-task reset-stack` разрешён только
  из `backlog`/`blocked`, очищает `stack_run` и оставляет старый каталог как
  evidence; следующий запуск создаёт новый `stack_run`/каталог. Из `running`/
  `awaiting_spec` — `invalid_transition` (сначала cancel/block).
- Если worktree потерян, implementation начинается с карточки 1; это
  детерминированно и не пытается угадать «какие изменения уже есть». Цена —
  повторная реализация; она видна в ledger.

### 8.3. Hash guard

- Точки проверки: вход в planning, вход в plan_review, каждая
  implementer/verifier/closing-сессия, внешний `commitWorktree` и `mergeBranch`.
- Проверяются SPEC и PLAN: `sha256` точных байтов; `spec.hash`/
  `approval.hash`/`plan.hash` из `card.json`.
- Mismatch: `blocked` с причиной `SPEC.md changed after approval; restore it or
  reset the stack` (аналогично для PLAN); новая платная сессия и merge не
  запускаются. `retry` после восстановления байтов продолжает; иначе — reset.
- Approval меняет только строку `Status:` (как `confirmSpecStatus`), затем
  хэшируются уже утверждённые байты.
- Для `flow=session` hash guard не применяется.

## 9. Стоимость

### 9.1. Источники и инварианты

- **Ledger карточки** — `card.json.usage[]`, детализация по сессиям.
- **Агрегат team** — `team.json.summary.cost`, `agentUsage`,
  `summary.appliedUsageKeys`.
- **`--max-cost`** — единственный глобальный cap; он проверяется до новой
  платной сессии по агрегату, а не по локальному счётчику mini-stack.
- **Per-agent budget** — из registry, как в stack/team; применяется к каждой
  роли.
- **Unknown ≠ 0.** Неизвестная стоимость даёт `costKnown=false`; с
  `--max-cost` новые платные сессии запрещены, пока стоимость не станет
  известной или cap не снят явно.
- **Free** — известный `$0` (`opencode-go/hy4-flash-free` и т.п.) остаётся
  known zero, а не unknown.

### 9.2. Exactly-once

1. Перед сессией `card-checkpoint` резервирует `usageKey` (стабильный
   `${stackRun}/${taskId}/${seq}`) и пишет pending-запись с ролью/агентом/
   моделью/attempt/phase.
2. После сессии запись получает `sessionId`, `cost`, `costKnown`,
   `state=complete`; `card.json` атомарно обновляется.
3. Только затем delta применяется к `team.json`: `summary.cost`,
   `agentUsage`, `summary.appliedUsageKeys += usageKey` в одной атомарной
   записи `team.json`.
4. На resume/новом run для каждого `usageKey`, которого нет в
   `appliedUsageKeys`, delta применяется ровно один раз; ключ добавляется в ту
   же запись. Ключи, уже присутствующие, не применяются повторно.
5. Падение между 1 и 2: pending без `cost` считается unknown, не нулём; сессия
   может быть повторена, но новый ключ не переиспользует старый.
6. Падение между 2 и 3: карточка уже содержит complete-запись, team — нет;
   reconciliation добавит дельту.
7. Падение после 3: team содержит ключ и дельту; повторного счёта нет.

`team.json.summary.appliedUsageKeys` — новое optional-поле (старые файлы
читаются как пустой массив; невалидное значение — `invalid_checkpoint`).
Для обратной совместимости `summary.awaitingSpec` и остальные поля не меняются.

### 9.3. Что не считается

- Переходы доски, `--board`, `--board-graph`, `spec-ready` (файловые операции
  и hash), approval, resume без новой сессии.
- Gate/checks, commit, merge, post-merge gate, apply — это не модельные сессии.
- Человеческие заметки и события.
- Auto-lead остаётся в `team.leadCost`; его сессии не попадают в ledger
  карточки, чтобы не считать дважды.

### 9.4. Cap и preflight

- До claim/первой сессии проверяются все роли stack и эффективная модель
  implementer; неизвестная модель с `--max-cost` — отказ до сессии.
- Card `assignee`/`model` выбирают только implementer-шаг. Architect, planner,
  reviewer, verifier и `implementer-local` используют stack-профиль/registry,
  как `--pipeline stack`. Если у карточки задан `model`/`assignee`, он
  перекрывает mechanical-routing для implementer-шага; local используется,
  только когда card-override нет (это правило проверяется тестом).
- Cap общий для team-прогона; новый run, продолжающий старый `stack_run`,
  поднимает уже потраченное из ledger до проверки новой сессии, чтобы retry не
  обходил `--max-cost`.

## 10. Совместимость с phase 1

- **v6 читается.** `--board`/`--board-graph` работают на v6 read-only без
  миграции; пишущие команды мигрируют в v7. v5→v7 идёт через v6.
- **Обычные карточки.** `flow=session`, `stack_run=NULL`, `card.json` нет;
  `runTask`, ready-предикат, gate/merge/accept, `team.json` и exit codes не
  меняются.
- **`spec-ready` без `stack_run`.** Остаётся phase 1: только
  `awaiting_spec → backlog`, без файла/hash/approval/модели/сессии/расхода;
  `attempt` не меняется. Это P7, не откат.
- **`spec-ready` со `stack_run`.** Расширение: проверка `card.json`, справочная
  проверка hash, confirm Status, approval, `phase=planning`, затем
  `Board.markSpecReady`. Модель/сессия/расход не появляются; `attempt` не
  меняется.
- **`awaiting_spec` доски.** Остаётся durable-паузой: team не берёт, не
  `waiting`, exit 2, `team.json.status=waiting`, `closeTeam` отказывает.
  Для stack-карточки одновременно существует `card.phase=awaiting_spec`; это не
  второй статус доски, а checkpoint-фаза.
- **`team.json`.** Старые файлы без `appliedUsageKeys` читаются как пустые; без
  `awaitingSpec` — как 0. Новые поля optional; битые значения —
  `invalid_checkpoint`.
- **Старые `run.json` stack** не переписываются; корневой `--pipeline stack`
  продолжает работать по своим правилам.
- **Phase 1 acceptance.** Граф не получает обязательных `flow`/`stack_run`;
  read-only команды не создают `.deus`; ready parity и `spec-ready`
  status-only для обычных карточек сохраняются.

## 11. Критерии приёмки

Каждый пункт проверяется тестом/командой, а не «на глаз». Пометка `(2a)`,
`(2b)`, `(2c)` — этап, на котором пункт становится обязательным. Финальная
приёмка phase 2 включает все пункты; 2b/2c не начинаются без verify предыдущего
этапа.

| Этап | Обязательные пункты |
|---|---|
| **2a** | §11.1, §11.2, §11.3 с пометкой `(2a)`, §11.4 planning/regression, §11.6 CLI/typecheck |
| **2b** | §11.3 с пометкой `(2b)`, §11.4 implementing/external merge, §11.6 оставшиеся CLI-пункты |
| **2c** | §11.5, §11.6 C16/live smoke |

В 2a stack-карточки для тестов создаются через Board API/feature-флаг; live-CLI
`--board-flow stack|stack_strict` до 2c возвращает `invalid_input`.

### 11.1. Схема и flow

- [ ] (2a) v6-фикстура с задачами, `model`, зависимостями и `execution_ref`
      мигрирует в v7: строки, статусы, индексы, `model`, `attempt` на месте;
      `PRAGMA table_info` содержит `flow`/`stack_run`; CHECK принимает три
      значения и отвергает `bogus`; `user_version=7`.
- [ ] (2a) Повторное открытие v7 идемпотентно; v5→v7 и v4→v7 проходят; v6
      read-only `--board`/`--board-graph` не мигрируют; version >7 — ошибка.
- [ ] (2a) Все старые строки имеют `flow=session`, `stack_run=NULL`.
- [ ] (2a) `--board-task add --board-flow session` создаёт `flow=session`;
      default — session; неизвестное значение — exit 1, задача не создана.
- [ ] (2a) live-CLI `--board-flow stack|stack_strict` отклоняется с
      `invalid_input` до 2c; через Board API/feature-флаг создаётся нужное
      значение для тестов.
- [ ] (2c) После cost-гейта live-CLI принимает `stack|stack_strict` и создаёт
      карточку с нужным `flow`.
- [ ] (2a) `flow=session` не получает `stack_run`/`card.json`; `flow=stack` с
      выключенным feature-флагом не мутирует доску/worktree и не создаёт
      сессию.

### 11.2. Discover, approval, SPEC

- [ ] (2a) `flow=stack` + `questions=[]`: auto-approval в том же прогоне;
      `card.json` содержит `approval.mode=auto`, совпадающие `spec.hash` и
      `approval.hash`, `phase=planning`; доска не уходит в `awaiting_spec`;
      planning-сессия стартует в том же прогоне.
- [ ] (2a) `flow=stack` + непустые вопросы: `card.phase=awaiting_spec`,
      `status=waiting`, доска `awaiting_spec`, exit 2, planning-сессии нет;
      `team.json.status=waiting`, `summary.awaitingSpec` корректен.
- [ ] (2a) `flow=stack_strict` + пустые вопросы: всегда `awaiting_spec`, без
      auto-approval; approval появляется только после `spec-ready`.
- [ ] (2a) `spec-ready` stack-карточки: confirm Status, hash точных байтов,
      approval, `phase=planning`, доска `backlog`; модель/сессия/расход
      отсутствуют; `attempt` не меняется.
- [ ] (2a) `spec-ready` stack-карточки с отсутствующим/пустым SPEC, битым
      `card.json` или несовпадающим `stack_run` — ошибка, доска остаётся
      `awaiting_spec`, событие/approval не теряются.
- [ ] (2a) `spec-ready` обычной карточки (`stack_run=NULL`) без файла SPEC
      успешен, `attempt` не меняется, `.deus`/`card.json` не создаются.
- [ ] (2a) Правка SPEC после approval блокирует planning; возврат байтов
      позволяет resume; hash mismatch не создаёт новую paid-сессию.

### 11.3. Checkpoint, resume, cross-run

- [ ] (2a) Начальный `card.json` создаётся до первой paid-сессии; падение
      между `attachStackRun` и `card.json` не оставляет вечный `blocked`:
      следующий прогон создаёт checkpoint для того же `stack_run` и начинает
      discover без второго attach.
- [ ] (2a) Падение между `card.json phase=awaiting_spec` и `board.awaitSpec`:
      следующий прогон идемпотентно парковывает доску, сессии нет.
- [ ] (2a) Падение между approval в `card.json` и `spec-ready` доски:
      повторный `spec-ready` идемпотентен, approval не дублируется.
- [ ] (2a) `retry`/`spec-ready` → **новый** `--team-run` с другим `runId`
      использует старый `stack_run`, не создаёт второй `card.json` и не
      повторяет discover.
- [ ] (2a) `--resume` с тем же `runId` продолжает с последней durable-фазы;
      завершённые discover/planning/review не повторяются.
- [ ] (2b) Resume при существующем worktree продолжает с `currentCard`; при
      потерянном worktree/другом attempt начинает implementing с карточки 1,
      сохраняя approval/PLAN; тест на оба пути.
- [ ] (2a) `card.json` с чужим `taskId`/`stackRun`/version → `blocked`,
      `invalid_checkpoint`, без paid-сессии.
- [ ] (2b) `cancel` во время running: runner останавливается на safe boundary,
      не запускает новую сессию/merge, `card.status=cancelled`,
      `board.cancelled`; `stack_run` сохранён, resume запрещён.

### 11.4. Planning, implementing, внешний merge

- [ ] (2a) Planner 1–8 карточек; 9+ — один plan-limit rework, второй —
      `blocked`; `planRework` независим; PLAN/plan.json атомарны; SPEC/PLAN
      hash проверяется до plan_review.
- [ ] (2b) Hash guard проверяется перед implement/closing-сессиями и внешним
      commit/merge; mismatch — `blocked`, merge не выполняется.
- [ ] (2b) Внутренние карточки выполняются последовательно в одном worktree
      карточки доски; отдельный worktree на внутреннюю карточку не создаётся;
      `dirty_worktree` проверяется один раз на team-прогон.
- [ ] (2b) Implementer/verifier/closing используют те же gate/verdict
      контракты, что stack; `cardRework`/`cardPlanRework` независимы; внутренний
      `blocked` не запускает внешний merge.
- [ ] (2b) `assignee`/`model` карточки влияют только на implementer; роли
      architect/planner/reviewer/verifier и `implementer-local` получают
      stack-профиль/registry; preflight неизвестного агента/модели — до
      claim/сессии.
- [ ] (2b) После успешного mini-stack внешний team делает commit, merge,
      post-merge gate, `submit`, `accept`; `done` только при
      `verification.status=passed`; внутренний stack не вызывает
      commit/merge/accept сам.
- [ ] (2b) Две stack-карточки: провал одной не валит соседнюю; упавшая
      `blocked`, успешная `done`; exit 2; `team.json` отражает обе.
- [ ] (2a) `flow=session` регрессия: одна executor-сессия, прежние
      prompt/gate/merge/accept, `stack_run` не появляется.

### 11.5. Стоимость

- [ ] (2c) Перед paid-сессией есть pending `usageKey`; после — complete с
      `sessionId`/`cost`/`costKnown`; `team.json` получает delta и ключ.
- [ ] (2c) Падение между `card.json` и `team.json`: resume добавляет delta
      ровно один раз; падение после `team.json` не удваивает.
- [ ] (2c) Новый team run с существующим `stack_run` поднимает прежний ledger;
      `team.json.summary.cost`/`agentUsage` не теряют и не удваивают прошлые
      сессии; `--max-cost` видит их до новой сессии.
- [ ] (2c) Unknown cost/pending после падения: `costKnown=false`, не `$0`;
      с `--max-cost` новая paid-сессия запрещена; known zero остаётся known
      zero.
- [ ] (2c) Preflight всех ролей и implementer-модели; per-agent budget
      применяется; auto-lead остаётся в `leadCost` и не попадает в ledger
      карточки.
- [ ] (2c) `team.json` старого формата без `appliedUsageKeys` читается; битое
      значение — `invalid_checkpoint`; `summary.awaitingSpec` не регрессирует.

### 11.6. CLI, документация, проверки

- [ ] (2a) `--board` показывает `flow`, `stack=<phase>`, `stack_run`, путь к
      SPEC и `approve:` только для stack-карточек; для `flow=session` вывод
      прежний; read-only, без `.deus`/миграции.
- [ ] (2a) `--board` при `stack_run` без `card.json` печатает `stack: missing`
      и не падает, exit 0.
- [ ] (2a) `--board-flow`/`--board-task spec-ready`/`retry`/`reset-stack`
      описаны в help и README; `--board-graph` не получил обязательных полей.
- [ ] (2c) `SYSTEM_INVARIANTS.md` C16 фиксирует: flow/stack_run, card-checkpoint,
      hash guard, resume matrix, cost reconciliation, external merge/accept.
- [ ] (2a/2b/2c) `npm run typecheck` — exit 0; `npm test` — exit 0;
      `git diff --check` — 0; unit/CLI-тесты не создают `.deus` у read-only
      команд и не делают платных вызовов.
- [ ] (2c) Live smoke (или явный deferral с бюджетом) на одной stack-карточке:
      auto-approval, `awaiting_spec`, resume, внешний merge/accept; evidence
      записан в `.context/`, без вывода секретов.

## 12. Решения Q1–Q5 (подтверждены 2026-12-07)

Открытых вопросов по scope/архитектуре phase 2 нет. Решения ниже обязательны для
планировщика; менять их можно только новым решением пользователя.

### Q1. Разбиение phase 2

**Решение:** 2a → 2b → 2c, как в §3.2. **Первый активный scope — 2a.** 2b и 2c
получают отдельные `PLAN.md` после verify предыдущего этапа.

**Следствие:** `flow=stack|stack_strict` для живых платных прогонов отклоняется
до cost-гейта 2c. В 2a stack-карточки создаются только через Board API/
feature-флаг в тестах; CLI `--board-flow stack|stack_strict` возвращает
`invalid_input`. Планировщик сейчас делает план только на 2a.

### Q2. Восстановление `stack_run` без `card.json`

**Решение:** hybrid. Auto-rediscover того же `stack_run` разрешён только если
checkpoint отсутствует и нет approval/завершённых paid-записей. Если checkpoint
битый, approval/usage уже есть или файл пропал после paid-работы — `blocked` и
explicit `--board-task reset-stack`.

**Следствие:** `Board.detachStackRun`/`reset-stack` входит в recovery-контур 2a;
старый каталог не удаляется и остаётся evidence. Новый платный discover после
потери оплаченного checkpoint без reset запрещён. Тесты: оба пути, crash между
`attachStackRun` и `card.json`.

### Q3. Смена `flow` после создания

**Решение:** разрешена только из `backlog`, при `stack_run=NULL` и отсутствии
`card.json`, через `--board-task set-flow`. После старта stack — только
`reset-stack`/новая карточка.

**Следствие:** `Board.setFlow` проверяет статус/`stack_run`/наличие checkpoint;
из `claimed`/`running`/`awaiting_spec`/`blocked`/`review`/`done`/`cancelled` —
`invalid_transition`. Смена `flow` не удаляет evidence и не переписывает
`stack_run`.

### Q4. Внутренний `closing`/docs

**Решение:** включён. Mini-stack выполняет verifying и closing/docs до внешнего
merge. Толкование §1.3 подтверждено: внутренние карточки доводятся до
implemented/verified/closed, внешний commit/merge/post-gate/submit/accept
остаётся team.

**Следствие:** `phase=closing` и `status=succeeded` входят в `card.json`;
внешний merge начинается после closing. Если closing не нужен, это будет новое
решение, а не скрытая опция.

### Q5. Формат `stack_run`

**Решение:** plain runId (`run-[A-Za-z0-9]+`) в `board_tasks.stack_run`; версия,
фаза, approval, PLAN и ledger — в `card.json`.

**Следствие:** `Board` не парсит JSON checkpoint и не хранит `spec_hash`;
несовпадение version/`taskId`/`stackRun` ловится `card-checkpoint` при чтении и
даёт `invalid_checkpoint`/`blocked`. Миграция v7 добавляет только `flow` и
`stack_run`.

## 13. Риски и деградационные пути

| Риск | Что может сломаться | Мера |
|---|---|---|
| Cross-file окно `card.json` ↔ board | Пауза без статуса или статус без checkpoint; вечный `blocked` | Порядок §8.1, идемпотентный `awaitSpec`/`spec-ready`, auto-rediscover по Q2 |
| Ложный `stack_run` | Session-карточка получает указатель на несуществующий checkpoint | `flow`/флаг до claim/start; attach только stack-flow; тесты session/disabled |
| Cross-run resume | Новый team run создаёт второй checkpoint и теряет approval | `stackRun=task.stackRun ?? teamRunId`; attach только при null; тест нового run после retry/spec-ready |
| Падение до первого `card.json` | `stack_run` есть, checkpoint нет, retry не может продолжить | Начальный checkpoint до paid-сессии; auto-rediscover при отсутствии approval/usage |
| Потеря/двойной счёт стоимости | Cap обходится или трата исчезает | Pending/complete ledger, `appliedUsageKeys`, reconciliation, unknown≠0 |
| Hash SPEC/PLAN | Merge изменённого после approval контракта | Guard перед planning/review/implementer/close/commit/merge; mismatch → blocked |
| Retry после merge-провала | Повторная реализация или потеря работы | Детерминированное правило worktree/attempt; при потере — implementing с карточки 1; ledger и approval сохраняются |
| Rebuild `board_tasks` | Потеря строк/индексов на живой доске | Одна транзакция, backup, v6→v7/v5→v7/v4→v7, повторное открытие, read-only v6 |
| Промежуточный stage 2a/2b | Недоделанный mini-stack запускают на живой доске | `flow=stack` отклоняется до 2c; feature-флаг только для тестов |
| Cancel во время сессии | Merge после отмены или новая paid-сессия | Проверка board status на safe boundary; cancel не ждёт модели; `stack_run` audit |
| Битая/чужая checkpoint | Чужой taskId/stackRun/version исполняется | `invalid_checkpoint`, `blocked`, explicit reset |
| Q4-толкование | Если реализация отклонится от подтверждённого §1.3, 2b/acceptance станут неверны | Толкование подтверждено 2026-12-07; отклонение — defect spec |
| Старые v6/team.json | Миграция ломает существующую доску/resume | v6 read-only, optional-поля, старые значения по умолчанию, тесты |
| Чрезмерный diff phase 2 | Снова Critical по lifecycle | Staging Q1; каждый этап mergeable; review после каждого этапа |

### 13.1. Деградационные пути

- Нет `card.json` и нет approval/usage → безопасный discover, а не `blocked`.
- Есть approval/usage, checkpoint потерян → `blocked` + reset, без повторной
  платной работы.
- Модель/роль недоступна → ошибка до claim/сессии; карточка остаётся в
  прежнем статусе, стоимость не появляется.
- Стоимость unknown с cap → новые сессии запрещены; resume без новых сессий
  разрешён, показывается `cost=unknown`.
- Worktree потерян → implementing с карточки 1; approval/PLAN/ledger
  сохраняются; повторная цена видна.
- Merge/post-gate упал → `review`/`blocked`; внутренний checkpoint остаётся
  `succeeded` как evidence; `done` не ставится.
- Cancel → `cancelled`, `stack_run` остаётся; resume запрещён; evidence не
  удаляется.

## 14. Подтверждённые границы

- Пользователь подтвердил Q1–Q5 2026-12-07; open questions по scope нет.
- Толкование Q4 §1.3 подтверждено: mini-stack включает
  implementing/verifying/closing, внешний merge/accept — нет.
- Q1 = staging: активный план сейчас только на 2a; 2b и 2c планируются после
  verify предыдущего этапа. `flow=stack` для живых платных прогонов выключен до
  2c.
- Q2 = hybrid recovery; Q3 = `set-flow` только из `backlog` без `stack_run`/
  `card.json`; Q4 = closing/docs внутри; Q5 = plain runId.
- `SPEC.md` не является `PLAN.md`: карточки реализации, зависимости и точные
  файлы — работа planner, не этого документа.
