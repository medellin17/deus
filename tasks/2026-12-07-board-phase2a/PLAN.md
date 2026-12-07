# PLAN: карточка-мини-стек — durability + planning (phase 2, этап 2a)

> Task: `2026-12-07-board-phase2`
> Status: accepted — phase 2a (review pass 2026-12-07; Rework 1b; отчёт .context/plan-review-report-phase2a.md)
> SPEC: [`SPEC.md`](SPEC.md) — `Status: confirmed`, активный этап **2a**
> Дата: 2026-12-07
> Baseline: HEAD `9e1a07c` (phase 1 archived)
> Граница плана: только SPEC §3.4. `implementing`/`verifying`/`closing`,
> внешний merge и cost reconciliation — 2b/2c, отдельных планов ещё нет.
> Порядок: C1 → C2 → C3 → C4 → C5 → C6 → C7 → C8 → C9 → C10 → C11 → C12

## 0. Scope 2a

План покрывает ровно DoD 2a (SPEC §3.4):

1. схема v7: `flow`, `stack_run`, миграция v6→v7 (и v4/v5→v7), read-only v6;
2. Board API `flow`/`attachStackRun`/`detachStackRun`/`setFlow`, расширенные
   `awaitSpec`/`markSpecReady`;
3. `card-checkpoint` + `card.json` в `.deus/runs/<stackRun>/<taskId>/`,
   атомарная запись, начальный checkpoint до первой платной сессии;
4. discover/approval/hash: auto-approval, пауза, `stack_strict`, бесплатный
   `spec-ready` для stack-карточки;
5. planning/plan_review: planner 1–8 карточек, один plan rework, PLAN hash,
   review pass; implementing не запускается;
6. pause/resume same-run и cross-run по `stack_run`, hybrid recovery,
   `reset-stack`;
7. CLI `add`/`set-flow`/`spec-ready`/`retry`/`reset-stack`, `--board` для
   stack-карточек, `--board-graph` на v7;
8. документация/инварианты 2a и полная верификация.

Не входит: `implementing`, `verifying`, `closing`, внутренние карточки,
внутренний gate/verifier, внешний `commit`/`merge`/post-merge gate/`submit`/
`accept` для stack-карточки, cost reconciliation, `appliedUsageKeys`,
per-agent budget mini-stack, live smoke, включение `flow=stack|stack_strict`
в live-CLI. Это 2b/2c (SPEC §3.4, §11).

## 1. Design brief

### 1.1. Источник истины и один writer

| Состояние | Где живёт | Единственный writer | Читают |
|---|---|---|---|
| `status`, `flow`, `stack_run` карточки | `board.db` v7 | `Board` (`board.ts`) | team, CLI, graph |
| фаза/approval/hash/ledger | `card.json` | `card-checkpoint` (`card-checkpoint.ts`) | team, CLI `--board`, CLI `spec-ready` |
| team-агрегат, resume прогона | `team.json` / `run.json` | `team` / pipeline | team |
| `SPEC.md`, `PLAN.md`, `plan.json`, `questions.md`, attempt-артефакты | `.deus/runs/<stackRun>/<taskId>/` | `card-checkpoint` + `card-stack` (только runner-owned файлы) | planner/reviewer через prompt, человек, `--board` |

Правила:

- `Board` **не читает** `card.json` и не хранит `spec_hash`/`phase`.
- `card-checkpoint` **не пишет** `board.db`.
- `team.ts` оркестрирует оба, но не становится вторым писателем их файлов.
- `--board` читает `card.json` только read-only и никогда не создаёт `.deus`.
- Файлы карточки не попадают в корень проекта и не пишутся в worktree.

### 1.2. Состояния 2a

Разрешённые строки (подмножество SPEC §6.2):

| Board | `stack_run` | `card.json` | Смысл в 2a |
|---|---|---|---|
| `backlog` | `NULL` | нет | `flow=session` или stack ещё не стартовал |
| `backlog` | `NULL` | старый card (evidence) | После `reset-stack`; к текущему `stack_run` не относится |
| `backlog` | set | `blocked`, `phase=implementing` | План принят, 2a staging; после `retry` |
| `backlog` | set | `blocked`, `phase=planning/plan_review` | После `retry`; resume по checkpoint |
| `backlog` | set | `running`, `phase=planning/plan_review` | Короткое окно: `runCardStack` нормализовал status, board уже backlog |
| `claimed` | set | `running`, `phase=discover` | Claim/start ещё не завершены |
| `running` | set | `running`, `phase=discover/planning/plan_review` | 2a-фазы исполняются |
| `running` | set | `waiting`, `phase=awaiting_spec` | Короткое окно: card записан, `board.awaitSpec` ещё не вызван |
| `running` | set | `blocked`, `phase=implementing` | Crash между card-write C7 и `board.block` C9; recovery закрывает |
| `awaiting_spec` | `NULL` | нет | Ручная пауза phase 1 |
| `awaiting_spec` | set | `waiting`, `phase=awaiting_spec` | Mini-stack ждёт `spec-ready` |
| `blocked` | set | `blocked/failed/interrupted` | Ошибка 2a; нужен `retry`/reset |
| `blocked` | set | `blocked`, `phase=implementing` | Staging-останов после принятого плана |
| `blocked` | `NULL` | старый card (evidence) | После `detachStackRun` (не `reset-stack`); нужен `retry`/повторный запуск |
| `cancelled` | set | `cancelled` | Отменена, `stack_run` — audit |

Запрещено в 2a:

- `flow=session` + `stack_run != NULL` или `card.json`;
- `flow=stack|stack_strict` + `stack_run=NULL` + **текущий** `card.json`
  (старый каталог после reset — evidence, не текущий checkpoint);
- `card.taskId != task.id`, `card.stackRun != board.stack_run`,
  `card.flow != task.flow`;
- `phase=awaiting_spec` при `status != waiting` (кроме окна, закрываемого
  идемпотентной парковкой, и terminal `cancelled`);
- `card.status=waiting` вне `phase=awaiting_spec`;
- `approval` без совпадающих `spec.hash == approval.hash`;
- `phase` начиная с `planning` без approval; `plan_review` и позже без `plan`;
- `succeeded` вне `phase=closing`; в 2a `succeeded` недостижим;
- durable `board.blocked` + `card.phase=awaiting_spec/waiting` (recovery
  обязан запарковать, а не блокировать);
- `board.cancelled` + `card.running/planning/plan_review/implementing`
  (spec-ready/cancel обязаны отклонить запись);
- смена `flow` при `stack_run != NULL`.

### 1.3. Инварианты и где проверяются

| # | Инвариант | Проверка |
|---|---|---|
| I1 | `flow=session` проходит старый путь и не получает `stack_run`/`card.json`; stack-ветка не запускается | C8 team regression; C1 rows default |
| I2 | `stack_run` ставится только `flow=stack|stack_strict`, только после `start`, только при `NULL`, идемпотентно; другое значение — `invalid_transition` | C2 API tests; C8 ordering test |
| I3 | Для stack-карточки начальный `card.json` (`phase=discover`, `status=running`) записан **до** первой платной сессии | C6 executor-order test; C8 team ordering |
| I4 | `card.json` валиден по version/taskId/stackRun/flow/phase/status; битый или чужой — `invalid_checkpoint`, `blocked`, без сессии | C3, C8 |
| I5 | `approval` появляется только после `Status: confirmed`; `spec.hash == approval.hash == sha256` точных байтов; `plan.hash` — точные байты `PLAN.md`, `plan.json` соответствует `PLAN.md`; approval обязателен для `planning/plan_review/implementing/verifying/closing`, plan — с `plan_review` | C3, C5, C7 hash/tamper tests |
| I6 | `card.phase=awaiting_spec ⇔ card.status=waiting` для живых статусов (`cancelled` — terminal); card пишется раньше `board.awaitSpec`; повторная парковка идемпотентна | C6, C8 crash-window tests |
| I7 | Planning/plan_review не запускаются при изменённом SPEC; IMPLEMENTING не запускается вообще | C7 tamper test; C9 stop test |
| I8 | Принятый PLAN не перепланируется: `phase=implementing` возвращает terminal 2a-результат без сессии; card при этом `status=blocked` (staging), а не `running` | C7, C8, C9 |
| I9 | `flow=stack` с выключенным runtime не мутирует доску/worktree и не создаёт сессию; с настроенным `maxCost` — видимая ошибка (`cost_not_ready`), а не тихий `skipped`/exit 0 | C8 |
| I10 | Card-сессии 2a не добавляются в `team.json`; результат несёт `costKnown=false` для **любой** stack-карточки, дошедшей до card-stack (ledger может быть пуст после crash), `appliedUsageKeys` не появляется | C9 team.json test |
| I11 | Read-only v6 (`--board`, `--board-graph`) не мигрирует, не создаёт `.deus`, читает старые строки как `flow=session` | C1, C10 |
| I12 | `spec-ready` обычной карточки остаётся phase-1 status-only: без файла/hash/approval/сессии/расхода, `attempt` не меняется | C5 regression |
| I13 | Recovery stack-карточек идёт **до** `selectReadyTasks`: `awaiting_spec` паркуется, missing-card с пустым каталогом возвращается в `backlog` одним атомарным `Board.recoverStack`, артефакты/битый card — `blocked`; вечного `blocked` нет по построению перехода, а не по последовательности вызовов | C2/C8 recovery tests |
| I14 | `card.json` пишется через CAS по хэшу прочитанных байтов; конкурентная запись не теряет updates и возвращает `invalid_checkpoint`/conflict до board-перехода | C3 CAS tests; C5 |
| I15 | `CardPhase` — только enum из §6.1; `blocked/failed/interrupted` — статусы. Post-retry resumable-фаза нормализуется в `status=running` до сессии; `waiting` только при `awaiting_spec` | C3, C6, C8, C9 tests |

### 1.4. Порядок старта stack-карточки (SPEC §8.1, уточнённый)

До первой платной сессии, строго в этом порядке:

0. **Recovery до выбора задач** (`recoverRunningTasks`): runner-owned `running`
   stack-карточка не блокируется вслепую. Валидный card
   `phase=awaiting_spec/status=waiting` без approval → `Board.awaitSpec` от
   lead/recovery actor (без сессии). Card отсутствует и каталог пуст (у
   `running` или уже `blocked` с `stack_run`) → `Board.recoverStack` одним
   вызовом: `running|blocked → backlog`, `stack_run` сохраняется, `attempt` не
   меняется; следующий обычный прогон делает attach-less init/discover. Card
   отсутствует, но в каталоге есть артефакты, или card битый/чужой → `blocked
   invalid_checkpoint` + reset. Остальные фазы `running` — прежний `blocked` +
   `retry` (это не missing-card окно).
1. `task.flow` и наличие card-stack runtime проверяются **до** `taskSettings`,
   budget/claim в детерминированном порядке: `session` → старый путь; stack
   без runtime → `error invalid_input` (exit 1, без мутаций); затем stack с
   `maxCost` → `error cost_not_ready` (exit 1, без claim/worktree/сессии);
   только после этого — stack-путь.
2. Если `stack_run` уже set и `card.phase=implementing` — terminal 2a-ответ до
   claim (план принят, implementing — 2b); `card.status=running` при этом
   нормализуется в `blocked`.
3. `claim` (CAS); worktree; `board.start(<teamRun>/<taskId>)`.
4. `stackRun = task.stackRun ?? teamRunId`.
5. Если `task.stackRun` был `NULL` — `Board.attachStackRun(taskId, stackRun,
   claimToken)`; если set — значение не перезаписывается.
6. `card-checkpoint` читает `card.json`:
   - файла нет и каталог пуст/отсутствует → атомарно пишет начальный
     `phase=discover`, `status=running`, `taskId`, `stackRun`, `flow`,
     `attempt`, `worktree`;
   - файла нет, но в каталоге есть `SPEC.md`/`questions.md`/plan/step
     артефакты → `blocked invalid_checkpoint`, explicit reset;
   - файл есть → валидирует `taskId`/`stackRun`/`version` и нормализует
     post-retry `blocked/failed/interrupted` в `status=running` до сессии.
7. Только после этого `card-stack` вызывает `architect`/`planner`/`reviewer`.

Окно «attach без card.json» безопасно: платной сессии ещё не было; следующий
прогон создаёт начальный checkpoint для того же `stackRun` и начинает discover
без второго attach.

### 1.5. Матрица resume 2a (SPEC §8.2, только 2a-строки)

| `stack_run` | checkpoint | Действие 2a |
|---|---|---|
| `NULL` | нет | новый stack: attach, начальный card, discover |
| set | нет, каталог пуст | auto-rediscover того же `stack_run`; начальный card; discover; без attach |
| set | нет, в каталоге есть артефакты | `blocked invalid_checkpoint`; новый платный сеанс запрещён; нужен `reset-stack` |
| set | битый / чужой taskId/stackRun/version | `blocked invalid_checkpoint`; `reset-stack` |
| set | `awaiting_spec`, approval нет | идемпотентный `Board.awaitSpec`; сессии нет |
| set | `awaiting_spec`, approval есть | hash check → `phase=planning`, продолжить planning |
| set | `planning` + approval | SPEC hash check; planner |
| set | `planning` + валидные `PLAN.md`/`plan.json`, card ещё не обновлён | принять файлы в checkpoint (hash + `phase=plan_review`) без новой сессии |
| set | `plan_review` | SPEC/PLAN hash check; reviewer |
| set | `implementing` | принятый PLAN, terminal 2a-ответ; `status` нормализуется в `blocked`; сессий нет |
| set | `blocked/failed/interrupted` | только после `retry` → `backlog`; `runCardStack` нормализует status в `running` для resumable-фазы, resume по фазе |
| set | `cancelled` | resume запрещён; только audit |

Recovery (до выбора задач) для runner-owned `running` stack-карточки:

- card `awaiting_spec/waiting`, approval нет → `awaitSpec`, а не `blocked`;
- card нет + пустой каталог (`running` или `blocked`) → `Board.recoverStack`
  одной транзакцией → `backlog` с тем же `stack_run`; следующий прогон делает
  init/discover без attach;
- card нет + артефакты, card битый/чужой → `blocked invalid_checkpoint`;
- card `phase=implementing` → `blocked` с причиной staging/2b (card уже
  `blocked` после C7), без сессии.

`retry` не меняет `flow`/`stack_run` и не создаёт второй `card.json`.
Cross-run resume использует `task.stackRun`, а не новый `runId`. `reset-stack`
разрешён только из `backlog`/`blocked`, одной транзакцией очищает `stack_run`
и возвращает `blocked` в `backlog` (`Board.resetStack`); старый каталог
остаётся evidence; следующий запуск создаёт новый `stack_run`/каталог.

### 1.6. Точки отказа и деградация

| Окно/точка | Что происходит | Мера |
|---|---|---|
| attach ↔ начальный card | `stack_run` set, card нет, доска `running`/`blocked` | recovery: `Board.recoverStack` одной транзакцией → `backlog`, тот же `stack_run`; следующий прогон: пустой каталог → init/discover без attach; артефакты → blocked + reset |
| card `awaiting_spec` ↔ `board.awaitSpec` | card waiting, доска `running` | recovery: `Board.awaitSpec` (lead), сессии нет; durable `blocked`+`waiting` не возникает |
| C7 pass ↔ C9 staging | card `implementing/blocked`, доска ещё `running` | recovery block; `retry` → `backlog`; 2a early-skip без сессии |
| `spec-ready`/`cancel` гонка | card и board могут разойтись | CLI-гард по статусу доски + CAS по хэшу файла; `cancelled` card отвергается |
| approval в card ↔ `spec-ready` доски | card planning, доска awaiting_spec | повторный `spec-ready` идемпотентен, approval не дублируется |
| `PLAN.md`/`plan.json` записаны ↔ card обновлён | card planning, файлы валидны | принять файлы в checkpoint без новой сессии; иначе planner |
| падение в paid-сессии | сессия оплачена, usage ещё не записан | 2a не пишет pending; `costKnown=false` для любой stack-карточки в card-stack; live stack-flow выключен до 2c, где появятся pending/reconciliation |
| SPEC/PLAN изменён после approval | hash mismatch | `blocked` с причиной; новая платная сессия и review не запускаются |
| worktree потерян/другой attempt | planning не зависит от worktree | planning продолжается; правило `currentCard` — 2b |
| битый/чужой card | `invalid_checkpoint` | `blocked`, без paid-сессии, explicit reset |

2a **не** вводит pending-записи и reconciliation. Чтобы это не закрыло путь 2c,
`card.json.usage[]` уже содержит `usageKey`, `sessionId`, `role`, `agent`,
`model`, `attempt`, `phase`, `cost`, `costKnown`, `state`, `recordedAt`;
`team.json` в 2a не мутируется mini-stack'ом и не получает `appliedUsageKeys`.
Живой `flow=stack` запрещён до 2c, поэтому потеря/двойной счёт стоимости на
пользовательской доске невозможны. Это граница 2a, а не постоянное поведение.

### 1.7. Миграция v7

- `SCHEMA_VERSION = 7`.
- `board_tasks` пересобирается (SQLite не меняет CHECK/набор колонок через
  `ALTER`): все колонки v6 + `flow TEXT NOT NULL DEFAULT 'session'
  CHECK(flow IN ('session','stack','stack_strict'))` + `stack_run TEXT NULL`.
- Новых колонок `spec_hash`, `phase`, `stack_status` нет.
- Индексы v6 пересоздаются; добавляется partial
  `idx_board_tasks_stack_run ON board_tasks(stack_run) WHERE stack_run IS NOT NULL`.
- `migrate`: `ensureBoardTaskColumns` → `if (version < 6) migrateBoardTasksV6`
  → `if (version < 7) migrateBoardTasksV7`; одна транзакция `BEGIN IMMEDIATE`;
  `user_version=7`; повторное открытие — no-op; version > 7 — прежняя понятная
  ошибка.
- v4/v5 идут через v6-rebuild, затем v7-rebuild. Read-only v6 не мигрирует;
  `toTask` подставляет `flow="session"`, `stackRun=undefined`, если колонок нет.
- Перед миграцией рабочей БД — backup `board.db` (процедура пользователя в
  README, как в phase 1; автоматический backup не добавляется).

### 1.8. Модули и границы 2a

| Модуль | Что делает | Чего не делает |
|---|---|---|
| `src/v2/store.ts` | схема v7, миграция, владелец `board.db` | не знает card/stack-фазы |
| `src/v2/board.ts` | `flow`/`stack_run`, переходы, события, `attach/detach/setFlow`/`resetStack`, расширенные `awaitSpec`/`markSpecReady` | не читает файлы/card.json, не хранит hash |
| `src/v2/card-checkpoint.ts` (новый) | путь, read/write/init/validate, approval helper, append usage ledger | не открывает доску, не запускает сессии |
| `src/v2/card-stack.ts` (новый) | 2a phase machine: discover → awaiting_spec/planning → plan_review → accepted PLAN | не пишет board.db, не делает implementing/merge |
| `src/v2/team.ts` | маршрутизация flow, порядок старта, вызов `card-stack`, парковка, costKnown fail-closed | не второй writer card/board |
| `src/v2/cli.ts` | флаги, `spec-ready` stack-путь, `--board` stack-строки, help | не мигрирует на read-only, не создаёт `.deus` для read-only |
| `src/v2/README.md`, `SYSTEM_INVARIANTS.md` | поведение, v7, границы 2a | не обещают 2b/2c |

`card-stack.ts` переиспользует экспортированные чистые helper'ы
`stack.ts`/`stack-plan.ts` (`buildArchitectPrompt`, `parseArchitectDraft`,
`confirmSpecStatus`, `buildStackPlannerPrompt`, `buildStackReviewerPrompt`,
`parseStackPlan`, `renderStackPlanMarkdown`, `serializeStackPlan`,
`parseVerdict`, `PlanCardLimitError`). Сам `runStack` не переиспользуется:
у него другой durable-формат (`run.json`), другой набор фаз и риск регрессии
phase 1. Небольшой вызов `executor.run` (+ артефакт/usage) повторяется в
`card-stack.ts` осознанно: контракты (`ExecutorInput`, `StepExecution`,
`costKnown`, `attempt`) общие, а state machine — разный.

### 1.9. Альтернативы, влияющие на нарезку

| Развилка | Выбрано | Почему не иначе |
|---|---|---|
| Переиспользовать `runStack` целиком | нет; общие чистые helper'ы + свой 2a phase machine | `run.json`/`StackState` не совпадает с `card.json`; `runStack` тянет implementing/verifying и merge |
| Новый `card.json` формат | версия 1 по SPEC §7.2, поля 2b/2c зарезервированы, unknown keys сохраняются | schema drift сломает 2b/2c resume |
| `stack_run` на доске как JSON | plain runId (`run-[A-Za-z0-9]+`) | Q5: версия/фаза/hash — в card.json |
| Flow-флаг как env | инъекция `cardStack` в `CodingTeamOptions` (presence = enabled) | env глобален и не тестируется изолированно; CLI 2a всё равно отклоняет stack-flow |
| 2a-останов после принятого PLAN | board `blocked` с причиной «plan accepted; implementing is stage 2b», card `phase=implementing`, `status=blocked` одной записью C7 | это единственный существующий переход `running→blocked`; новый переход `running→backlog` не описан в SPEC §6.3. 2b заменит остановку продолжением implementing; одна card-запись убирает окно `running/implementing` |
| Recovery вместо `blocked` | stack-aware ветка в `recoverRunningTasks`: park `awaiting_spec`, missing-card → атомарный `Board.recoverStack`, артефакты → `blocked` | `block`+`retry` — две транзакции; падение между ними оставляет durable `blocked` (R2) |
| `reset-stack` | `Board.resetStack`: одна транзакция — `stack_run=NULL` + `backlog` | отдельные detach+retry оставляют `blocked` и crash-окно |
| Конкурентная запись card | CAS по SHA-256 прочитанных байтов (`writeCard(..., {expectFileHash})`) | rename атомарен, но read-modify-write теряет updates; новый схемный `revision` не нужен |
| `setFlow` проверяет отсутствие `card.json` | Board проверяет `status=backlog` и `stack_run=NULL`; CLI read-only проверяет card для текущего `stack_run` | `Board` не читает файлы (SPEC non-goal); старый каталог после reset — evidence, не текущий checkpoint |
| Ledger 2a | append-only complete-записи в card.json; team.json не трогаем; `costKnown=false` для любой card-stack-карточки | pending/reconciliation — 2c; crash-окно не должно выглядеть как known $0 |

### 1.10. Бюджет сложности

- Один rebuild таблицы, одна новая колонка `flow` + `stack_run`; без новых
  таблиц, без JSON-полей на доске.
- Один новый модуль checkpoint и один 2a phase machine; без второго DAG/движка.
- Ноль новых статусов доски; `awaiting_spec` переиспользуется.
- Одна recovery-ветка в `recoverRunningTasks`, один `Board.resetStack`, один
  CAS-параметр `writeCard`; без новых таблиц и фоновых процессов.
- Ноль изменений в `run.json`/старом `runStack`.
- Ноль cost-кода: только поля ledger и fail-closed `costKnown=false`.

### 1.11. Почему такой порядок карточек

C1 задаёт типы/колонки, без которых нельзя писать остальное. C2 добавляет
переходы, на которые опираются CLI и team. C3 создаёт единственный writer
checkpoint'а. C4/C5 дают человеческий вход (`add`/`set-flow`/`spec-ready`), причём
C5 использует тот же approval-helper, что потом auto-approval в C6. C6/C7
собирают phase machine без team, на fake executor — ошибки lifecycle ловятся
дешевле. C8/C9 встраивают её в team (порядок старта, cross-run, парковка,
staging-останов). C10 показывает состояния человеку, C11 фиксирует правила,
C12 прогоняет полный набор. После каждой карточки `npm run typecheck` и
затронутые тесты зелёные; полный `npm test` — на C12.

## 2. Карта зависимостей

| Карточка | Зависит от | Разблокирует |
|---|---|---|
| C1 | — | C2, C10 |
| C2 | C1 | C3, C4, C8, C10 |
| C3 | C1, C2 | C4, C5, C6 |
| C4 | C2, C3 | C5 |
| C5 | C3, C4 | C6 |
| C6 | C3, C5 | C7, C8 |
| C7 | C6 | C9 |
| C8 | C2, C6 | C9 |
| C9 | C7, C8 | C10 |
| C10 | C2, C3, C9 | C11 |
| C11 | C1–C10 | C12 |
| C12 | C1–C11 | — |

Циклов нет. Все карточки последовательные; параллельный запуск не планируется.

---

## C1. Схема v7: `flow`, `stack_run`, миграция и read-only v6

Status: [x] done — 2026-12-07 (SCHEMA_VERSION=7, `flow`/`stack_run`, `migrateBoardTasksV7`, v4/v5/v6→v7, fresh без rebuild, read-only v6; 100 tests + typecheck 0)

Type: exploratory
Files: `src/v2/store.ts`, `src/v2/board.ts`, `src/__tests__/v2/board.test.ts`, `src/__tests__/v2/cli-board.test.ts`

### Зачем?

`flow` управляет деньгами и сессиями, поэтому запрещённые значения должны быть
непредставимы на уровне схемы. Нужна атомарная идемпотентная миграция, которая
сохраняет строки, `model`, `attempt`, `execution_ref`, события и индексы, и
read-only путь, который продолжает работать на v6 без миграции.

### Что?

- `SCHEMA_VERSION = 7`; новая БД создаётся сразу как v7.
- `board_tasks`: все колонки v6 + `flow TEXT NOT NULL DEFAULT 'session'
  CHECK(flow IN ('session','stack','stack_strict'))` + `stack_run TEXT NULL`.
  `status CHECK` не меняется.
- `migrateBoardTasksV7` — rebuild по образцу `migrateBoardTasksV6`:
  скопировать все колонки явным списком, `flow='session'`, `stack_run=NULL`;
  удалить/переименовать; пересоздать индексы v6 и добавить partial
  `idx_board_tasks_stack_run`.
- `migrate`: `ensureBoardTaskColumns` → **fresh/уже-v7 DB**: прочитать
  `PRAGMA table_info(board_tasks)` до v6-ветки; если `flow` уже есть, v6- и
  v7-rebuild пропускаются; иначе `if (version > 0 && version < 6)
  migrateBoardTasksV6` → `if (version < 7) migrateBoardTasksV7`; одна
  транзакция `.immediate()`; `user_version=7`. На fresh DB (`version=0`,
  `SCHEMA` уже создала v7) rebuild-count = 0; v5/v4 проходят цепочку v6→v7.
- Идемпотентность: `user_version === 7` → no-op; version > 7 — прежняя ошибка.
- Read-only v6: `openStoreReadonly` не мигрирует; `TaskRow` получает
  `flow?: string`, `stack_run?: string | null`; `toTask` подставляет
  `flow="session"`, `stackRun=undefined`.
- Автоматический backup не добавляется; процедура копии `board.db` остаётся
  документацией (C11).

**Не входит:** Board API/переходы (C2), `card.json` (C3), изменение
`SCHEMA`-колонок `spec_hash`/`phase`.

### Как?

1. Добавить колонки в `SCHEMA` и отдельный `migrateBoardTasksV7`.
2. В `migrate` сначала проверить `PRAGMA table_info` на `flow`; только затем
   v6/v7-rebuild (`version > 0 && version < 6`, `version < 7`).
3. Обновить `TaskRow`/`toTask` под optional-поля (read-only v6).
4. Тесты:
   - v6-фикстура с задачами/`model`/зависимостями/`execution_ref`/событиями →
     v7: строки, статусы, `model`, `attempt`, индексы на месте;
     `PRAGMA table_info` содержит `flow`/`stack_run`; `user_version=7`;
   - CHECK: `flow='bogus'` → constraint error; `stack_run` nullable;
   - все старые строки `flow='session'`, `stack_run IS NULL`;
   - повторное открытие v7 идемпотентно; v5→v7 и v4→v7 проходят;
   - fresh DB (`version=0`, `SCHEMA` уже v7): `PRAGMA table_info` содержит
     `flow`/`stack_run` до версионных веток; rebuild-count = 0
     (v6/v7 rebuild не вызываются), `user_version=7`; данные/индексы на месте;
   - fresh DB не проходит промежуточную v6-таблицу: после открытия нет
     пересоздания без `flow`/`stack_run` (тест на порядок: table_info →
     rebuild-if-needed → user_version);
   - read-only v6: `--board`/`--board-graph` не меняют `user_version`, строки
     читаются как `flow=session`;
   - version > 7 — понятная ошибка без миграции;
   - `PRAGMA index_list` содержит `idx_board_tasks_stack_run`;
     `PRAGMA table_info` не содержит `spec_hash`/`phase`/`stack_status`.

### Зависимости и деградация

- Зависит от: нет.
- Деградация: ошибка миграции откатывает транзакцию; успешная миграция
  forward-only, восстановление из копии `board.db`. Read-only v6 работает.
- Откат: вернуть v6-схему/версию; данные без копии не откатить, копия
  обязательна.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/board.test.ts` — 0.
- `node --import tsx --test src/__tests__/v2/cli-board.test.ts` — 0.
- `npm run typecheck` — 0.

### Definition of Done

v7 создаётся/мигрирует идемпотентно, v4/v5/v6 покрыты тестами, read-only v6 не
мутирует, старые строки получают `session`/`NULL`, typecheck и тесты зелёные.

---

## C2. Board API: `flow`, `stack_run`, `attach/detach/setFlow`, расширенные переходы

Status: [x] done — 2026-12-07 (`TaskFlow`/`flow`/`stackRun`, `attach/detach/setFlow/resetStack/recoverStack`, расширенные `awaitSpec`/`markSpecReady`; board+lead 91 tests + typecheck 0)

Type: exploratory
Files: `src/v2/board.ts`, `src/__tests__/v2/board.test.ts`, `src/__tests__/v2/lead.test.ts`

### Зачем?

Доске нужен способ привязать stack-прогон и менять flow, не читая `card.json`,
а `awaitSpec` должен уметь парковать `running` stack-карточку по claim token.
Иначе team не сможет безопасно остановиться на паузе и продолжить cross-run.

### Что?

- Тип `TaskFlow = "session" | "stack" | "stack_strict"`.
- `BoardTask`: обязательный `flow: TaskFlow`, optional `stackRun?: string`.
- `CreateTaskInput.flow?: TaskFlow`; default `session`; невалидное —
  `invalid_input`; `createTask` пишет `flow`.
- `Board.attachStackRun(taskId, stackRun, claimToken?)`:
  - только `flow != session`, только `running`, только `stack_run IS NULL` или
    тот же `stackRun` (идемпотентно); другое непустое — `invalid_transition`;
  - `run-` id валидируется (`^run-[A-Za-z0-9]+$`);
  - событие `task/stack-attached` в той же транзакции; board status не меняется.
- `Board.detachStackRun(taskId, actor, reason)`:
  - только `backlog`/`blocked`; очищает `stack_run`; событие
    `task/stack-detached`; старый каталог не трогает.
- `Board.resetStack(taskId, actor, reason)` — hybrid recovery одной
  транзакцией:
  - только `backlog`/`blocked`, только stack-flow с `stack_run != NULL`;
  - очищает `stack_run`, при `blocked` переводит в `backlog`, чистит
    `blocked_reason`/`verification`/`result`/`execution_ref` (как `retry`, но
    **без** `attempt+1`), пишет событие `task/stack-reset`;
  - после неё следующий `--team-run` создаёт новый `stack_run`/каталог;
    старый каталог остаётся evidence.
- `Board.recoverStack(taskId, actor, reason)` — атомарный recovery
  missing-card одной транзакцией:
  - вход: `flow != session`, `stack_run != NULL`, статус `running`/`blocked`;
    `backlog` с тем же `stack_run` — идемпотентный no-op (успех, без второго
    события); остальные статусы — `invalid_transition`;
  - переводит в `backlog`, **сохраняет `stack_run`**, очищает
    `claim_token`/`lease_until`/`execution_ref`/`blocked_reason`/`verification`/
    `result_summary`/`artifacts`; `attempt` **не увеличивает**: это
    восстановление того же прогона до первой карточной сессии, а не новая
    попытка; `attempt+1` сломал бы соответствие `card.attempt` и worktree;
  - событие `task/stack-recovered` в той же транзакции;
  - карточку выбирает `recoverRunningTasks`/C8, `Board` файлы не читает.
- `Board.setFlow(taskId, flow)`:
  - только `backlog` и `stack_run=NULL`; иначе `invalid_transition`;
  - событие `task/flow-changed`; идемпотентный no-op при том же flow;
  - файлы не читает (см. §1.9).
- `Board.awaitSpec(taskId, actor, options?: {reason?, claimToken?, stackRun?})`:
  - из `backlog` — как phase 1;
  - из `running` — только stack-flow, с claim token или лидом, с
    `stackRun === row.stack_run`; очищает `claim_token`, `lease_until`,
    `execution_ref`; событие с `previousStatus`;
  - из `claimed` — `invalid_transition`.
- `Board.markSpecReady(taskId, actor, options?: {stackRun?, specHash?,
  approvalMode?})`:
  - из `awaiting_spec` → `backlog`;
  - `stackRun`, если передан, обязан совпасть с `stack_run`;
  - `specHash`/`approvalMode` — только payload события для аудита; точную
    проверку делает CLI/card-checkpoint до вызова;
  - без options — прежнее phase-1 поведение.
- `retry`/`cancel`/`done` не очищают `flow`/`stack_run`; `list` не меняется.

**Не входит:** чтение/запись `card.json`, hash, `spec-ready` stack-логика (C5),
team-маршрутизация (C8).

### Как?

1. Расширить типы, `TaskRow`, `toTask`, `CreateTaskInput`/`createTask`.
2. Реализовать `attachStackRun`/`detachStackRun`/`setFlow`/`resetStack`/
   `recoverStack` по образцу существующих переходов (`write`, `recordEvent`).
3. Расширить `awaitSpec`/`markSpecReady`, не ломая phase-1 вызовы.
4. Тесты:
   - default `session`; Board API создаёт `stack`/`stack_strict`; невалидный
     flow — `invalid_input`;
   - attach: до `start`/из `backlog`/для session — `invalid_transition`;
     после `start` — успех; повтор того же значения — no-op без второго
     события; другое значение — `invalid_transition`;
   - detach: только `backlog`/`blocked`; `stack_run` очищен, событие есть;
   - setFlow: только `backlog`+`NULL`; из `running`/`blocked` — ошибка; после
     detach разрешён; события;
   - awaitSpec из `running` stack-карточки: неверный token/stackRun —
     `not_owner`/`invalid_transition`; успех очищает claim/lease/execution;
     phase-1 `backlog`-вариант не изменился;
   - markSpecReady с несовпадающим `stackRun` — ошибка; payload содержит hash/
     mode; `attempt` не меняется;
   - resetStack: из `blocked` → `backlog`+`stack_run=NULL`+`stack-reset` в
     одной транзакции, `attempt` не меняется; из `backlog` — очищает только
     указатель; из `running`/`awaiting_spec` — `invalid_transition`;
   - recoverStack: `running` и `blocked` → `backlog`, `stack_run`/`attempt`
     сохранены, claim/lease/execution очищены, событие `task/stack-recovered`
     в той же транзакции; повторный вызов на `backlog` — no-op без второго
     события (идемпотентность); из `awaiting_spec`/`review`/`cancelled`/
     `done`/`session` — `invalid_transition`;
   - retry/cancel/done сохраняют `flow`/`stack_run`.

### Зависимости и деградация

- Зависит от C1.
- Деградация: все guards — `BoardError` до записи; идемпотентность attach не
  создаёт дублей событий.
- Откат: убрать методы/поля, вернуть старые сигнатуры; C8/C9 тогда не
  запускаются.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/board.test.ts src/__tests__/v2/lead.test.ts` — 0.
- `npm run typecheck` — 0.

### Definition of Done

API и переходы соответствуют §7.3, recovery-переходы (`resetStack`,
`recoverStack`) атомарны и идемпотентны по своим правилам, phase-1 поведение
`awaitSpec`/`markSpecReady`/`retry` не изменилось, все guards покрыты тестами.

---

## C3. `card-checkpoint`: единственный writer `card.json`

Status: [x] done — 2026-12-07 (`card-checkpoint` read/validate/CAS-write, init/appendUsage/approveSpec, unknown-key preservation; 40 tests + typecheck 0)

Type: exploratory
Files: `src/v2/card-checkpoint.ts` (новый), `src/__tests__/v2/card-checkpoint.test.ts` (новый), `src/v2/stack.ts` (только импорт/использование существующего `confirmSpecStatus`)

### Зачем?

Фаза, approval, hash и ledger должны переживать падение и не иметь второго
писателя. Нужен строгий read/validate/write API, который ловит чужой/битый
checkpoint до платной сессии и сохраняет поля, нужные 2b/2c.

### Что?

- `cardDirFor(projectDir, stackRun, taskId)` →
  `.deus/runs/<stackRun>/<taskId>/`; `cardFile` = `.../card.json`.
  `stackRun` (`^run-[A-Za-z0-9]+$`) и `taskId` (`^bt-[A-Za-z0-9]+$`)
  валидируются; никаких `..`/разделителей.
- `readCard(projectDir, stackRun, taskId): CardSnapshot | undefined` —
  read-only: отсутствие файла → `undefined`; невалидный JSON/схема →
  `CardCheckpointError("invalid_checkpoint")`; `CardSnapshot = {card,
  fileHash}` где `fileHash` — SHA-256 прочитанных байтов.
- `writeCard(projectDir, card, options: {expectFileHash?: string})` —
  **CAS**: перечитывает файл и сравнивает его хэш с `expectFileHash`
  (`undefined` = файла быть не должно); mismatch → `CardConflictError`
  (`invalid_checkpoint`, без записи). Затем атомарно `card.json.tmp` → rename;
  `updatedAt` обновляется; неизвестные top-level ключи сохраняются
  (read-modify-write), чтобы 2b/2c не теряли свои поля.
- `initCard({taskId, stackRun, flow, attempt, worktree})` — `version:1`,
  `phase:"discover"`, `status:"running"`, `questions:[]`, `usage:[]`,
  `planRework:0`, `planLimitRework:false`, `currentCard:0`, `cardRework:0`,
  `cardPlanRework:0`, `gateAttempt:0`, timestamps; пишется с
  `expectFileHash: undefined` (второй init → conflict).
- `appendUsage(card, {role, agent, model, sessionId, cost, costKnown, attempt,
  phase, state:"complete"})`:
  - `usageKey = ${stackRun}/${taskId}/${usage.length + 1}`;
  - append-only, ключ уникален; `costKnown=true` требует конечный `cost >= 0`,
    иначе `cost` отсутствует и `costKnown=false`.
- `approveSpec(snapshot, cardDir, mode: "auto"|"human")`:
  - отвергает `card.status === "cancelled"` (и любой terminal, кроме
    discover/awaiting_spec/planning-входа);
  - **если approval уже есть** — hash файла обязан совпасть с
    `approval.hash`; при совпадении вернуть snapshot **без записи** (phase/
    status не сбрасываются), при mismatch — `invalid_checkpoint`;
  - если approval нет: читает `cardDir/SPEC.md`, применяет `confirmSpecStatus`;
    если байты изменились — атомарно пишет; перечитывает и считает SHA-256
    точных байтов; `card.spec = {path:"SPEC.md", hash}`,
    `card.approval = {hash, approvedAt, mode}`, `phase="planning"`,
    `status="running"`; `spec.hash === approval.hash`; запись через CAS.
- `validateCard` (общий для read/init): version=1; taskId/stackRun/flow;
  `phase`/`status` из enum; `waiting` только при `phase=awaiting_spec`;
  `awaiting_spec` только `status=waiting` (кроме terminal `cancelled`);
  **approval обязателен для `planning/plan_review/implementing/verifying/
  closing`** и `spec.hash === approval.hash`; **plan обязателен для
  `plan_review/implementing/verifying/closing`**; `succeeded` только при
  `phase=closing`; `blocked/failed/interrupted` — статусы, допустимы с любой
  фазой; `cancelled` — terminal tombstone с любой фазой; `questions` ≤ 20 ×
  ≤ 2000; `usage` ключи уникальны и соответствуют `${stackRun}/${taskId}/n`.
- Модуль не импортирует `board.ts` и не открывает SQLite.

**Не входит:** запуск сессий, парсинг SPEC/PLAN моделью, board-переходы (C5+),
pending-записи и reconciliation (2c).

### Как?

1. Типы `CardCheckpoint`, `CardPhase`, `CardStatus`, `CardUsage`,
   `CardCheckpointError`.
2. Пути + строгая валидация идентификаторов.
3. Атомарный write/read + `validateCard`.
4. `initCard`, `appendUsage`, `approveSpec`.
5. Тесты:
   - путь/`card.json`; запись атомарна (tmp исчез, rename на месте);
   - CAS: запись с устаревшим `expectFileHash` → `CardConflictError`, файл не
     изменён; второй `initCard` → conflict; успешный CAS обновляет `fileHash`;
   - отсутствие → `undefined`; битый JSON/схема/чужой taskId/stackRun/version
     → `invalid_checkpoint`;
   - невалидные phase/status-комбинации; `waiting` вне `awaiting_spec`;
     `succeeded` вне `closing`; `cancelled` допустим с любой фазой
     (terminal tombstone); questions > лимита;
   - approval обязателен для `planning/plan_review/implementing/verifying/
     closing` — по тесту на каждую фазу без approval; `plan` обязателен для
     `plan_review` и позже — тест без `plan`;
   - `approveSpec`: `Status: draft` → `confirmed`, hash считается по
     утверждённым байтам, `spec.hash === approval.hash`, mode сохраняется;
     повторный вызов при тех же байтах — no-op без изменения phase/status
     (в т.ч. на `phase=implementing`), при изменённых — ошибка; `cancelled` →
     ошибка до записи;
   - usage append-only, ключи уникальны, unknown cost не превращается в 0;
   - неизвестные top-level ключи сохраняются при update;
   - `..`/`/` в taskId/stackRun отклоняются;
   - `readCard` не создаёт каталогов и файлов.

### Зависимости и деградация

- Зависит от C1/C2 (тип `TaskFlow` можно импортировать из `board.ts`; файловый
  модуль не открывает доску).
- Деградация: любая невалидность — `invalid_checkpoint` до сессии; запись
  атомарна, старое содержимое остаётся при падении.
- Откат: удалить модуль и тесты; C4+ не запускаются.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/card-checkpoint.test.ts` — 0.
- `npm run typecheck` — 0.

### Definition of Done

Модуль — единственный writer `card.json`, схема/phase/status и approval-инварианты
валидируются, CAS защищает от потерянных updates, approval/hash считаются по
точным байтам, тесты покрывают битые, чужие и конкурентные записи.

---

## C4. CLI: `--board-flow`, `set-flow`, `reset-stack`, cancel stack-карточки

Type: mechanical
Files: `src/v2/cli.ts`, `src/__tests__/v2/cli-board.test.ts`
Status: [x] done — 2026-12-07 (`--board-flow` add/set-flow, live stack rejected 2a, read-only probes, `set-flow`/`reset-stack`, stack-cancel guard + card CAS; cli-board 60 tests + typecheck 0)

### Зачем?

Человеку нужны входы для выбора flow до старта и для hybrid recovery. В 2a
live-CLI не должен позволять запустить недоделанный mini-stack, поэтому
`stack`/`stack_strict` отклоняются до 2c.

### Что?

- `CliOptions.boardFlow?: string`; разбор `--board-flow <value>`.
- `--board-flow` допустим только с `--board-task add` или `set-flow`; иначе
  `invalid_input`.
- Значение вне enum — `invalid_input`, exit 1, задача не создаётся.
- В 2a: `session` разрешён; `stack`/`stack_strict` — `invalid_input` (до 2c).
- `add`: передаёт `flow` в `Board.createTask`; без флага — `session`.
- `set-flow`: требует `--board-id`/`--board-flow`; **read-only probe** доски и
  задачи до writable-открытия; если у задачи `stack_run` set — read-only
  `readCard` для текущего checkpoint и отказ (`invalid_transition`) при его
  наличии; иначе `Board.setFlow`; печатает `task: <id> flow: <flow>`.
- `reset-stack`: требует `--board-id`; read-only probe; вызывает
  `Board.resetStack(id, actor, "reset-stack")` — одна транзакция:
  `stack_run=NULL`, из `blocked` → `backlog`; печатает `status: backlog`,
  `stack_run: cleared` и путь старого каталога как audit.
- `cancel` stack-карточки (существующий action): read-only probe и **гард
  статуса**: в 2a разрешены только `backlog`/`blocked`/`awaiting_spec`;
  `running`/`claimed`/`review` → `invalid_transition` до любых записей
  (safe-boundary cancel — 2b). Затем `Board.cancel`; card пишется
  `status="cancelled"` через CAS (`expectFileHash` от read-only snapshot),
  фаза не меняется; при conflict — один re-read+CAS, иначе warning. Card
  отсутствует/битый → warning, board-отмена успешна (audit). Уже
  `cancelled` card не перезаписывается.
- Help/usage обновляются; `--board-flow` описан.
- Exit: успех 0; invalid input/transition/checkpoint — 1.

**Не входит:** stack-логика `spec-ready` (C5), `--board` рендер (C10),
разрешение live stack-flow (2c), safe-boundary cancel во время paid-сессии
(2b).

### Как?

1. Добавить поле/флаг/ветки разбора и взаимоисключения.
2. `add`: провалидировать flow и передать в Board.
3. `set-flow`/`reset-stack` — отдельные case'ы в `runBoardTask` с read-only
   probe до writable-открытия.
4. `cancel`: гард статуса, затем `Board.cancel`, затем CAS-запись card.
5. Тесты:
   - `add --board-flow session` → `flow=session`; без флага — default;
   - `add --board-flow bogus` → exit 1, задача не создана;
   - `add --board-flow stack` и `stack_strict` → `invalid_input`, задача не
     создана;
   - `--board-flow` без `add`/`set-flow` → `invalid_input`;
   - `set-flow` из `backlog` → `session`; из `running` → exit 1; при
     `stack_run` set и существующем card — `invalid_transition` без записи;
   - `set-flow --board-flow stack` → `invalid_input` в live-CLI;
   - `reset-stack` из `backlog`/`blocked`: `stack_run` очищен, доска
     `backlog`, событие `task/stack-reset`; из `running`/`awaiting_spec` —
     exit 1; старый каталог напечатан и не удалён;
   - `reset-stack`/`set-flow` без доски → `not_found`, exit 1, `.deus` не
     создан;
   - `cancel` stack-карточки из `backlog`/`blocked`/`awaiting_spec`:
     доска `cancelled`, card `status=cancelled`, `stack_run` сохранён, сессий
     нет; при отсутствующем/битом card — warning, отмена успешна; повторный
     `cancel`/CAS-conflict не воскрешает card;
   - `cancel` stack-карточки из `running`/`claimed`/`review` → exit 1, доска
     и card не изменены;
   - usage/help содержит новые флаги.

### Зависимости и деградация

- Зависит от C2 (методы) и C3 (путь старого каталога для сообщения).
- Деградация: read-only probe не создаёт доску; ошибки — код 1.
- Откат: убрать флаги/actions; Board API остаётся.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/cli-board.test.ts` — 0.
- `npm run typecheck` — 0.

### Definition of Done

CLI принимает `session`, отклоняет `stack|stack_strict` до 2c, `set-flow`/
`reset-stack` работают по правилам (reset из `blocked` возвращает `backlog`),
cancel stack-карточки не оставляет `cancelled` + `card.running` и отклоняет
`running`/`claimed`/`review`, read-only команды не создают `.deus`.

---

## C5. `spec-ready` для stack-карточки и общий approval-helper

Type: exploratory
Files: `src/v2/cli.ts`, `src/v2/card-checkpoint.ts`, `src/__tests__/v2/cli-board.test.ts`, `src/__tests__/v2/card-checkpoint.test.ts`, `src/__tests__/v2/board.test.ts`
Status: [x] done — 2026-12-07 (stack `spec-ready`: status guard, confirm/hash/human approval/planning via CAS, exact `backlog` no-op, hash guard, phase-1 untouched; cli-board+card-checkpoint+board 178 tests + typecheck 0)

### Зачем?

`spec-ready` обычной карточки остаётся status-only (P7). Для stack-карточки он
должен бесплатно подтвердить SPEC, посчитать hash, записать approval и
`phase=planning`, не создавая модель/сессию/расход, и быть идемпотентным после
падения между approval и доской.

### Что?

- В `runBoardTask` ветка `spec-ready`:
  - read-only probe задачи; если `stackRun` нет — прежний
    `Board.markSpecReady(id, actor)` (phase-1 не меняется);
  - если `stackRun` есть: `readCard(projectDir, stackRun, id)` (snapshot с
    `fileHash`); отсутствие/битый/чужой taskId/stackRun/flow → ошибка exit 1,
    доска и события не меняются; `card.status=cancelled` → ошибка;
  - **гард board-статуса до любой записи card:**
    - `task.status=awaiting_spec` — основная ветка;
    - `task.status=backlog` — только точный no-op (ниже); иначе
      `invalid_transition`;
    - `blocked`/`running`/`review`/`done`/`cancelled` — `invalid_transition`
      до записи card;
  - `SPEC.md` отсутствует/пустой → ошибка exit 1;
  - approval нет → `approveSpec(snapshot, cardDir, "human")` (C3): confirm
    Status, hash, `phase=planning`, `status=running`, запись через CAS;
    `CardConflictError` → ошибка exit 1, board не меняется;
  - approval есть → hash файла обязан совпасть с `approval.hash`, иначе
    ошибка (approval сохраняется); phase/status не сбрасываются;
  - **no-op идемпотентность:** если доска уже `backlog`, а card
    `phase=planning` и approval/hash совпадают с файлом — команда успешна,
    ничего не пишет (ни card, ни board, ни событие); это повтор после падения
    уже после успешного `spec-ready`;
  - только после успешного approval (или no-op) — для основной ветки
    `Board.markSpecReady(id, actor, {stackRun, specHash, approvalMode})`;
  - `attempt` не меняется; модель/сессия/расход не появляются.
- Phase-1 карточка (`stack_run=NULL`) не читает файлы и не создаёт `.deus`.
- Ошибки не теряют approval/событие: доска остаётся `awaiting_spec` (или
  `backlog` в no-op-ветке), card — в прежнем валидном состоянии.

**Не входит:** discover/auto-approval (C6), planning (C7), `--board` рендер
(C10).

### Как?

1. Вынести чтение/подтверждение/hash в `card-checkpoint.approveSpec`, чтобы
   C6 использовал тот же helper для `mode="auto"`.
2. В CLI разделить stack/session ветки `spec-ready` после read-only probe.
3. Тесты:
   - stack: `Status: draft` → `confirmed`, `spec.hash === approval.hash`,
     `approval.mode="human"`, `phase=planning`; доска `backlog`; `attempt` тот
     же; `.deus` уже существует, новых сессий/расхода нет;
   - повторный `spec-ready` после approval идемпотентен, approval не
     дублируется, hash не пересчитывается;
   - повторный `spec-ready`, когда доска уже `backlog`, card `planning`,
     approval/hash совпадают: exit 0, ни card, ни board, ни событие не
     меняются;
   - `spec-ready` при board `blocked`/`running`/`review`/`done`/`cancelled` →
     `invalid_transition`, card не изменён;
   - card `cancelled` + board `awaiting_spec` → ошибка до записи;
   - CAS-conflict между read и write → exit 1, board `awaiting_spec`, card не
     изменён;
   - board `backlog` без валидного approval/planning (и с mismatch hash) →
     `invalid_transition`, без записи;
   - отсутствующий/пустой SPEC, битый card, чужой stackRun → exit 1, доска
     `awaiting_spec`, approval не потерян;
   - изменённые байты после approval → ошибка, approval сохранён;
   - обычная карточка: `attempt` не меняется, `card.json`/`.deus` не
     создаются, поведение phase 1;
   - событие `task/spec-ready` содержит `specHash`/`approvalMode`.

### Зависимости и деградация

- Зависит от C3 (helper) и C4 (CLI-каркас).
- Деградация: любая ошибка — exit 1, доска остаётся `awaiting_spec`; повторный
  вызов безопасен.
- Откат: вернуть `spec-ready` к status-only для всех карточек; C6 тогда не
  получает approval.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/cli-board.test.ts src/__tests__/v2/card-checkpoint.test.ts src/__tests__/v2/board.test.ts` — 0.
- `npm run typecheck` — 0.

### Definition of Done

`spec-ready` stack-карточки делает confirm/hash/approval/phase planning без
сессии и расхода, только из `awaiting_spec` (или точный `backlog` no-op),
CAS-запись и ошибки не теряют состояние; phase-1 карточка не регрессировала.

---

## C6. `card-stack` 2a: discover, approval, пауза

Type: exploratory
Files: `src/v2/card-stack.ts` (новый), `src/__tests__/v2/card-stack.test.ts` (новый), `src/v2/card-checkpoint.ts`

### Зачем?

Нужен исполнимый 2a phase machine, который до любой платной сессии проверяет
checkpoint, проводит discover, пишет SPEC, делает auto-approval или паузу и
идемпотентно продолжается. Он не должен трогать доску: это делает team.

### Что?

- `runCardStack(options): Promise<CardStackResult>`:
  - вход: `projectDir`, `task: {id, flow, attempt, title, goal}`,
    `stackRun`, `runId`, `workDir`, `cardDir`, `agents` (`StackAgents`),
    `executor`, `modelFor?`, `timeoutMs`, `signal?`, `onProgress?`, `maxCost?`;
  - `taskText = "${title}\n\n${goal}"` передаётся в `buildArchitectPrompt` и
    `buildStackPlannerPrompt`; пустой title/goal → `invalid_input` до сессии;
  - результат: `{ status: "awaiting_spec"|"plan_accepted"|"blocked"|"failed"|
    "interrupted"|"cancelled", card, error? }`;
  - **не** вызывает `Board`.
- Preflight до сессии: card существует и валиден; `card.taskId/stackRun/flow`
  совпадают; `maxCost` задан → terminal `error cost_not_ready` до сессии
  (fail-closed staging guard, 2c снимет).
- **Модель `phase`/`status` (M1):**
  - `CardPhase` — только `discover/awaiting_spec/planning/plan_review/
    implementing/verifying/closing`; `blocked/failed/interrupted` — статусы,
    не фазы. Диспетчеризация строго по `phase`.
  - terminal: `status=cancelled` → `cancelled` без сессии; `status=succeeded`
    или `phase=implementing` → `plan_accepted` без сессии, но только если card
    проходит validate (approval + plan, C3/M4); `status=running` при
    `phase=implementing` нормализуется в `blocked` до возврата.
  - resumable-фазы `discover/planning/plan_review`: если `status` ∈
    `blocked/failed/interrupted` (после `retry`), атомарно (CAS) поставить
    `status=running` **до** любой сессии; `status=waiting` вне
    `phase=awaiting_spec` → `blocked invalid_checkpoint`.
  - `phase=awaiting_spec`: `waiting` без approval → `awaiting_spec` без
    сессии; с approval → hash check, нормализация в `planning` и продолжение.
- `phase=discover`:
  - **adoption до architect (M5):** если в card dir есть валидный
    `discover-attempt-*.md` (последний по номеру) и approval нет — распарсить
    его, атомарно записать/сверить `SPEC.md` (approved SPEC не
    перезаписывается), принять `spec/questions` в card (CAS) и перейти к
    auto/human-ветке **без сессии**;
  - артефакты противоречивы (invalid draft, SPEC без валидного артефакта,
    questions.md без draft) → `blocked invalid_checkpoint`;
  - артефактов и SPEC нет → architect: `buildArchitectPrompt(taskText)` →
    executor → `discover-attempt-N.md` → `parseArchitectDraft` → атомарно
    `SPEC.md` → `card.spec`/`questions` (CAS) →
    - `flow=stack` и `questions=[]` → `approveSpec(..., "auto")`; phase planning;
    - иначе → `phase=awaiting_spec`, `status=waiting`, `questions.md`; вернуть
      `awaiting_spec`;
    - invalid JSON/oversize questions → `blocked` (fail-closed).
- `phase=planning/plan_review` → не повторять discover.
- `appendUsage` после каждой сессии (даже failed), `state="complete"`,
  `usageKey` стабилен.
- Артефакты и SPEC/PLAN — только в card dir, не в worktree/корне.

**Не входит:** planning/review (C7), board-переходы и claim (C8), implementing.

### Как?

1. Скелет phase dispatcher + `CardStackResult`.
2. Общий `runStep` (executor → StepExecution → artifact → appendUsage) внутри
   модуля; без `persistRunState`/`run.json`.
3. Discover-ветка с approval helper C3.
4. Тесты с fake executor:
   - executor при вызове видит уже существующий `card.json`
     (`phase=discover`, `status=running`) — порядок I3; prompt содержит
     title+goal, не только id;
   - `flow=stack` пустые вопросы: `approval.mode="auto"`, hashes равны,
     `phase=planning`; planning-сессия в этом же вызове не обязательна (C7), но
     результат не `awaiting_spec`;
   - непустые вопросы: `waiting/awaiting_spec`, `questions.md`, planning-сессии
     нет;
   - `stack_strict` пустые вопросы: всегда `awaiting_spec`, approval нет;
   - повторный вызов при `awaiting_spec` без approval: сессий нет,
     идемпотентно;
   - approval + phase awaiting_spec: нормализуется в planning после hash check;
   - `discover` adoption: crash после `discover-attempt.md` (до SPEC), после
     SPEC (до card), после questions → следующий вызов не запускает architect,
     принимает артефакт; approved SPEC не перезаписывается;
   - противоречивые артефакты (invalid draft / SPEC без draft) → `blocked
     invalid_checkpoint`, сессий нет;
   - post-retry: `phase=discover`+`status=blocked` и `phase=planning`+
     `status=interrupted` → нормализуются в `running`, сессия запускается;
   - `status=waiting` вне `awaiting_spec` → `blocked invalid_checkpoint`;
   - `status=cancelled` → terminal, сессий нет;
   - phase implementing/status running → terminal `plan_accepted`,
     card.status становится `blocked`, сессий нет; без approval/plan — blocked;
   - битый/чужой card: `blocked invalid_checkpoint`, сессий нет;
   - `maxCost` задан: `error cost_not_ready`, executor не вызван;
   - usage-запись после сессии, unknown cost не равен 0.

### Зависимости и деградация

- Зависит от C3 и C5 (approval helper).
- Деградация: любая невалидность — terminal результат без сессии; board
  переводит team (C8).
- Откат: удалить `card-stack.ts`; C7–C9 не запускаются.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/card-stack.test.ts src/__tests__/v2/card-checkpoint.test.ts` — 0.
- `npm run typecheck` — 0.

### Definition of Done

Discover/approval/пауза работают по SPEC §11.2 (2a), initial checkpoint
существует до сессии, adoption не оплачивает повторно, phase/status
нормализуются после retry, board не затронут.

Status: [x] done — 2026-12-07 (`runCardStack` discover/adoption/approval/pause, phase/status normalization, ledger via `appendUsage`; card-stack+card-checkpoint 67 tests + typecheck 0)

---

## C7. `card-stack` 2a: planning и plan_review

Type: exploratory
Files: `src/v2/card-stack.ts`, `src/v2/card-checkpoint.ts`, `src/__tests__/v2/card-stack.test.ts`

### Зачем?

Нужен принятый PLAN с durable hash и одним rework, но без implementing. Plan
limit, reviewer rework и hash guard должны жить в checkpoint, а не в памяти
модели, иначе resume повторит платные шаги или примет изменённый контракт.

### Что?

- `phase=planning`:
  - hash guard: файл `SPEC.md` == `card.spec.hash` == `approval.hash`, иначе
    `blocked` (SPEC changed after approval);
  - planner step: `buildStackPlannerPrompt(taskText, spec, reworkFeedback,
    questions)`; executor; usage; artifact `plan-attempt-N.md`;
  - `parseStackPlan`; `PlanCardLimitError` → если `planRework===0` и
    `!planLimitRework` → `planLimitRework=true` + feedback и **один** повтор
    planner; иначе `blocked` (`plan rework limit reached`);
  - invalid plan → `blocked` (fail-closed);
  - атомарно писать `PLAN.md` (детерминированный render) и `plan.json`
    (`serializeStackPlan`) в card dir; `plan.hash = sha256(PLAN.md bytes)`;
    `phase=plan_review`; persist (CAS).
- `phase=planning`, но `PLAN.md`/`plan.json` уже валидны и совпадают (окно
  между записью файлов и card): принять их в card (hash + plan_review) без
  новой сессии.
- `phase=plan_review`:
  - hash guard до review: SPEC и PLAN; `plan.json` валиден и соответствует
    `PLAN.md`;
  - reviewer step (`buildStackReviewerPrompt`), usage, artifact
    `plan-review-attempt-N.md`;
  - `parseVerdict`; повторная проверка SPEC/PLAN hash после review (изменение
    во время review → `blocked`);
  - `pass` → **одной card-записью** `phase=implementing`, `status=blocked`
    (staging 2a; 2b переведёт в `running` при старте implementing) + plan
    ref; вернуть `plan_accepted` (сессий implementing нет). Отдельной записи
    `status=running` нет — окно `running/implementing` закрыто (M1);
  - `changes_requested` и `planRework===0` → `phase=planning`,
    `planRework=1`, feedback, очистить `plan` ref; один повтор;
  - `changes_requested` при `planRework===1` → `blocked`;
  - `blocked` verdict → `blocked`;
  - `phase=implementing` при повторном вызове → `plan_accepted` без сессий;
    `status=running` при этом нормализуется в `blocked`.
- `planRework` и `planLimitRework` независимы.
- PLAN/plan.json не пишутся в корень проекта/worktree.

**Не входит:** implementing/verifying/closing, card rework (2b), hash guard
перед merge (2b).

### Как?

1. Planning-ветка + `writeCardPlanFiles` (atomic, render/serialize).
2. Plan-limit rework и reviewer rework по semantics `runStack` (C4).
3. Двойной hash guard до/после review.
4. Тесты с fake executor:
   - 1–8 карточек — pass; PLAN/plan.json детерминированы, hash совпадает;
   - 9+ карточек — один plan-limit rework, второй — `blocked`; `planRework`
     не потрачен;
   - invalid plan JSON — `blocked`, сессий после неё нет;
   - `changes_requested` → один rework → pass; второй —
     `blocked`; `planLimitRework` не изменился;
   - SPEC изменён после approval → `blocked` до planner;
   - PLAN изменён до review → `blocked` до reviewer;
   - PLAN изменён во время review → `blocked`, verdict не принят;
   - `plan.json` не соответствует `PLAN.md` → `blocked`;
   - `phase=planning` + валидные файлы, card не обновлён → adoption без
     сессии;
   - `pass` → `phase=implementing`, `status=blocked` одной записью;
     повторный вызов не запускает сессий; `status=running` нормализуется в
     `blocked`;
   - SPEC изменён → blocked; **вернуть исходные байты → retry/resume →
     planner запускается** (новая paid-сессия только после восстановления);
   - crash после `PLAN.md` до card → adoption; crash после `pass` до
     `board.block` → card `blocked/implementing`, board закрывает recovery
     (C8/C9);
   - usage-записи planner/reviewer с phase/attempt.

### Зависимости и деградация

- Зависит от C6.
- Деградация: любой hash mismatch/invalid output — `blocked` до следующей
  сессии; принятый план не перепланируется.
- Откат: убрать planning/review ветки; card остаётся на discover.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/card-stack.test.ts` — 0.
- `npm run typecheck` — 0.

### Definition of Done

Planner/reviewer semantics SPEC §11.4 (2a) выполнены, PLAN hash и rework
durable, implementing не запускается (`phase=implementing/status=blocked`
одной записью), hash guard и restore→resume покрыты тестами.

Status: [x] done — 2026-12-07 (`runCardStack` planning/plan_review, plan-limit/reviewer rework, double hash guard, plan-file adoption, staging `implementing/blocked`; card-stack+card-checkpoint 82 tests + typecheck 0)

---

## C8. Team: recovery, маршрутизация flow, порядок старта, discover/пауза

Type: exploratory
Files: `src/v2/team.ts`, `src/__tests__/v2/team.test.ts`, `src/__tests__/v2/cli-team.test.ts`

### Зачем?

Durable-цепочка ломается именно здесь: `stack_run` должен появляться после
`start`, только у stack-карточки, а checkpoint — до первой сессии. Новый
`--team-run` обязан продолжить старый `stack_run`, а выключенный flow — не
мутировать доску.

### Что?

- `CodingTeamOptions.cardStack?: { agents: StackAgents; executor: Executor;
  modelFor?: ... }`; presence = feature enabled. CLI 2a его не передаёт.
- **Recovery до выбора задач (R1/R2):** `recoverRunningTasks` получает ветку для
  stack-карточек и вызывается до `selectReadyTasks`; missing-card sweep также
  выполняется на каждом прогоне (идемпотентно, без сессий):
  - candidate: `task.flow != session`, `stack_run` set, статус `running` или
    `blocked` (blocked нужен для окна, оставленного прошлой версией
    `block`+`retry`); `flow=session` — прежнее поведение recovery;
  - card `phase=awaiting_spec/status=waiting`, approval нет →
    `Board.awaitSpec(taskId, recoveryActor, {reason, stackRun})` вместо
    `board.block` (recoveryActor — lead, `assertOwnerIfLive` пропускает);
    сессии нет; board становится `awaiting_spec`;
  - card отсутствует, каталог пуст/отсутствует → **`Board.recoverStack`
    одним вызовом** (`running|blocked → backlog`, `stack_run` и `attempt`
    сохранены); никакого промежуточного durable `blocked`; следующий обычный
    прогон делает attach-less init/discover;
  - card отсутствует, но в каталоге есть SPEC/questions/plan/attempt-
    артефакты, или card битый/чужой → `blocked invalid_checkpoint`;
  - card `phase=implementing` → `blocked` с причиной staging/2b (card уже
    `blocked`); остальные resumable-фазы `running` → `blocked` + ручной
    `retry` (это не missing-card окно);
  - `blocked` с валидным card не трогается: это человеческий `retry`-путь.
- **Детерминированный приоритет guard-ов (m2/n2):** до `taskSettings`, budget
  и claim, строго в порядке:
  1. `flow=session` → старый путь;
  2. `flow != session` и нет runtime → `error invalid_input` («flow=stack
     disabled in this build»), team exit 1, без claim/worktree/сессии;
  3. runtime есть и `maxCost` задан → `error cost_not_ready`, exit 1, без
     claim/worktree/сессии;
  4. runtime есть, `maxCost` нет → stack-путь; `skipped` допустим только здесь
     для `phase=implementing` (план принят, 2b) или гонки доски, но не для
     выключенного runtime/`maxCost`;
  - `planTeamTasks`/preflight **не валидируют** `assignee`/`model` stack-карточек
    в 2a: они относятся только к implementer (2b); session-карточки
    валидируются как раньше. Тест: session + stack с неизвестным assignee —
    session выполняется, stack обрабатывается своим guard (не через
    `taskSettings`), прогон не падает из-за assignee.
- После claim/worktree/start:
  - `stackRun = task.stackRun ?? options.runId`;
  - attach только если `task.stackRun` пуст;
  - прочитать card; отсутствие:
    - пустой/нет каталога → `initCard` (phase discover) до сессии;
    - артефакты в каталоге → `blocked invalid_checkpoint`;
  - вызвать `runCardStack`;
  - `awaiting_spec` → `board.awaitSpec(taskId, actor, {reason, claimToken,
    stackRun})`, вернуть `skipped` с `boardStatus=awaiting_spec`;
  - `blocked/failed` → card status обновлён, `board.block` с причиной;
  - `interrupted` → card interrupted, `board.block`;
  - `cancelled` → `board.block`? Нет: card уже cancelled, board.cancel должен
    быть вызван CLI; team возвращает `skipped` без сессии;
  - `plan_accepted` → (C9) только `board.block`; card уже
    `implementing/blocked`;
  - worktree planning-only удаляется, если `!keepWorktrees`.
- Board `start`/`attach`/initial card порядок строго по §1.4.
- Cross-run: новый run B использует `task.stackRun=A`, каталог A; второго
  `card.json`/attach нет.
- `retry` возвращает в backlog, сохраняя `stack_run`; `reset-stack`
  (`Board.resetStack`) сразу даёт `backlog`/`NULL`.

**Не входит:** planning-ветка через team и staging-останов (C9), cost
reconciliation (2c), external merge.

### Как?

1. Добавить `cardStack` в options; guard flow/runtime — до `taskSettings`,
   budget и claim; `planTeamTasks` пропускает stack-карточки в 2a.
2. Вставить stack-ветку после `board.start` вместо executor/gate/merge.
3. Card existence/init/cross-run/attach по §1.4.
4. Recovery: stack-aware ветка в `recoverRunningTasks` до `selectReadyTasks`
   (park awaiting, missing-card → `Board.recoverStack`, артефакты/битый →
   blocked); missing-card sweep также на каждом прогоне для `blocked` +
   `stack_run` без card.
5. Приоритет guard-ов: flow/runtime → `maxCost` → stack-путь; `skipped` только
   для уже принятого плана (`phase=implementing`) и гонок доски.
6. Тесты (минимум два — end-to-end через `runCodingTeam`, не только `runTask`):
   - `flow=session` — прежний путь (одна сессия, gate/merge/accept);
   - stack без runtime — `error invalid_input`, team exit 1, статус/
     `stack_run`/worktree/сессии не меняются;
   - **приоритет (n2):** stack без runtime + `maxCost` → `invalid_input`
     (flow-gate первым), не `cost_not_ready`; stack с runtime + `maxCost` →
     `error cost_not_ready`, exit 1; в обоих случаях нет мутаций;
   - session + stack с неизвестным `assignee`: session-карточка выполняется,
     stack обрабатывается своим guard, прогон не падает с `invalid_input`
     из-за assignee (m2);
   - attach происходит после `start`, initial card — до первого executor call
     (executor проверяет файл);
   - cross-run B: используется каталог A, `stack_run` не перезаписан, второго
     card нет, discover не повторён;
   - **R1/R2 e2e (а):** stale lock/crash marker, board `running`, `stack_run`
     set, `card.json` нет, каталог пуст → `runCodingTeam` в recovery вызывает
     `recoverStack` → `backlog` (одна транзакция, без промежуточного
     `blocked`), затем обычный прогон создаёт card, discover, без второго
     attach и без сессии в recovery;
   - **R2 (б):** симуляция «board `blocked` + `stack_run` set + `card.json`
     отсутствует» → recovery находит blocked-candidate, `recoverStack` →
     `backlog`; вечного `blocked` нет;
   - **R2 (в):** повторный `recoverStack` на `backlog` — no-op, без второго
     события; `attempt`/`stack_run` не меняются;
   - **R2 (г):** после recovery board `backlog` + сохранённый `stack_run` →
     следующий run продолжает тот же checkpoint (`card.json`/каталог), не
     создаёт второй `stack_run` и не повторяет завершённый discover;
   - **R1 e2e (д):** board `running`, card `waiting/awaiting_spec`, approval
     нет → recovery вызывает `awaitSpec` (lead), доска `awaiting_spec`,
     сессий нет, exit 2; durable `blocked+waiting` не возникает;
   - артефакты без card → `blocked invalid_checkpoint`, сессий нет;
   - битый/чужой card → `blocked`, сессий нет;
   - card `implementing/status=running` → CAS-нормализация в `blocked` и
     terminal skip без сессии;
   - `retry`/`cancel` сохраняют `stack_run`; `reset-stack` очищает.

### Зависимости и деградация

- Зависит от C2, C6.
- Деградация: выключенный runtime — нулевая мутация; ошибки checkpoint —
  `blocked` без сессии; cross-run не создаёт второй checkpoint.
- Откат: убрать stack-ветку и option; team возвращается к 2a-поведению
  phase 1.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/team.test.ts src/__tests__/v2/cli-team.test.ts` — 0.
- `npm run typecheck` — 0.

### Definition of Done

Порядок старта §8.1 соблюдён; recovery до выбора задач закрывает crash-окна
(attach↔card, card↔awaitSpec, blocked+missing-card) атомарным
`Board.recoverStack`, без вечного `blocked`; приоритет guard-ов
flow/runtime → `maxCost` → stack детерминирован (n2); session-путь не
регрессировал; неизвестный assignee stack-карточки не валит прогон.

Status: [x] done — 2026-12-07 (`cardStack` option + guard order n2; stack recovery + missing-card `recoverStack`; attach/init before first session; cross-run A; team+cli 133 tests + typecheck 0)

---

## C9. Team: planning, staging-останов, resume/retry/reset, costKnown

Type: exploratory
Files: `src/v2/team.ts`, `src/__tests__/v2/team.test.ts`, `src/__tests__/v2/cli-team.test.ts`

### Зачем?

2a должен довести карточку до принятого PLAN, не запуская implementing и не
записывая в `team.json` неполную стоимость. Повторный прогон не должен
перепланировать принятый план; `retry`/`reset` должны продолжать по
`stack_run`.

### Что?

- В stack-ветке после `runCardStack`:
  - `plan_accepted` → card уже записан C7 как `phase=implementing,
    status=blocked`; **только** `board.block(taskId, actor, "plan accepted;
    implementing is stage 2b", claimToken)`, без второй записи card. Вернуть
    `blocked` с этим reason. Это staging-останов; 2b заменит её продолжением
    implementing. Если card всё же `status=running` — C8 уже нормализовал его
    в `blocked` до этого шага.
  - `awaiting_spec` → как C8; exit 2 через `summary.awaitingSpec`.
  - `blocked/failed/interrupted` → card status и `board.block`; exit 2.
  - `cancelled` → `skipped`, без сессии и без `board.block`.
- `runTask` для stack-карточки возвращает `cost: 0`, `costKnown: false`
  **всегда**, когда был вызван card-stack (независимо от наличия ledger):
  crash между сессией и `appendUsage` не должен выглядеть как known $0.
  `team.json` не читает неполную стоимость; 2c reconciler добавит дельту из
  ledger, когда появятся pending/reconciliation.
- `team.json` не получает `appliedUsageKeys` и cost карточки; `summary`
  считает только `awaitingSpec`/blocked/review как сейчас.
- Повторный `--team-run`:
  - card `phase=implementing` → terminal без сессии (I8);
  - `--resume <runId>` продолжает с последней durable-фазы, завершённые
    discover/planning/review не повторяются;
  - новый run B после `retry`/`spec-ready` использует `stack_run=A`;
  - `retry` из blocked сохраняет flow/stack_run/card; C6 нормализует
    `status=blocked` в `running` на resumable-фазе;
  - `reset-stack` (`Board.resetStack`) из blocked сразу даёт
    `backlog`+`stack_run=NULL`; следующий run создаёт новый `stack_run` и
    новый каталог, старый остаётся evidence.
- `cancel` stack-карточки — CLI-путь C4 (card `status=cancelled`); team в 2b
  добавляет safe-boundary остановку во время `running`. Здесь только читаем
  итоговое состояние: `cancelled` не оставляет `card.running`.

**Не входит:** implementing/verifying/closing, внутренний gate/verifier,
внешний commit/merge/submit/accept, reconcile/`appliedUsageKeys` (2c),
safe-boundary cancel во время running (2b).

### Как?

1. Mapping `CardStackResult` → board/`TaskRunResult`; `plan_accepted` — только
   `board.block`, card не переписывается.
2. `costKnown=false` для любого вызова card-stack; не добавлять сессии в team
   aggregate.
3. Тесты:
   - полный путь с fake executor: discover → auto-approval → planning →
     review pass; board `blocked` с причиной stage 2b, card
     `phase=implementing`, `status=blocked`; implementing-сессий нет; card
     записан ровно один раз после review;
   - crash между C7 pass и C9 `board.block`: card `implementing/blocked`,
     board `running` → recovery блокирует, `retry` → `backlog`; 2a early-skip
     без сессий;
   - retry-нормализация discover: `blocked` → `retry` → backlog, card
     `status=blocked/phase=discover` → прогон ставит `running` и запускает
     discover один раз;
   - retry-нормализация planning: то же для `phase=planning` + approval;
     planner не дублируется;
   - повторный прогон после pass — сессий нет, plan не перепланируется;
   - `--resume` с тем же runId: завершённые фазы не повторяются;
   - `retry` → backlog сохраняет `stack_run`/card; новый run B использует A;
   - **reset-последовательность:** `blocked` → `reset-stack` → board
     `backlog`+`stack_run=NULL` → новый run создаёт **новый** `stack_run` и
     каталог, старый `card.json` остаётся evidence;
   - team.json: `summary.cost=0`, card-сессии не добавлены,
     `appliedUsageKeys` отсутствует, `costKnown=false` даже при пустом ledger
     (crash до `appendUsage`);
   - exit codes: awaiting_spec → 2, staging blocked → 2, инфраструктура → 1.

### Зависимости и деградация

- Зависит от C7 и C8.
- Деградация: неполная стоимость не выдаётся за 0; принятый план не
  перепланируется; reset оставляет evidence.
- Откат: убрать staging-останов и costKnown-правило; C8 остаётся на
  discover/паузе; 2b не начинается.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/team.test.ts src/__tests__/v2/cli-team.test.ts` — 0.
- `npm run typecheck` — 0.

### Definition of Done

2a доходит до принятого PLAN и останавливается без implementing (`card.status=blocked`,
`phase=implementing`, одна запись C7 + `board.block`), retry нормализует
status, `reset-stack` возвращает backlog и новый run создаёт новый `stack_run`,
team.json не получает ложную стоимость (`costKnown=false` при любом card-stack).

Status: [x] done — 2026-12-07 (`plan_accepted` → `board.block` staging 2b без второй записи card; stack cost/`costKnown=false` в run и recovery; team 142 + полный прогон 972; typecheck 0)

---

## C10. `--board` для stack-карточек и `--board-graph` на v7

Type: mechanical
Files: `src/v2/cli.ts`, `src/__tests__/v2/cli-board.test.ts`, `src/__tests__/v2/board-graph.test.ts`

### Зачем?

Человек должен видеть flow, stack-фазу, `stack_run`, путь к SPEC и команду
`spec-ready`, не открывая файлы руками. Read-only гарантия phase 1 должна
сохраниться.

### Что?

- `showBoard` для `flow=stack|stack_strict` печатает строку с
  `flow=<flow> stack=<phase> stack_run=<run>`; `card.phase` читается
  read-only через `readCard` из card dir.
- Путь `spec:` = `.deus/runs/<stackRun>/<taskId>/SPEC.md`; `approve:` — та же
  команда `spec-ready`, что в phase 1.
- `approve:` печатается для **любой** `awaiting_spec`-карточки: session
  сохраняет phase-1 блок (`awaiting spec:`) без `flow=`/`stack=`/`spec:`;
  stack добавляет `flow=`, `stack=`, `stack_run=`, `spec:` и ровно одну
  строку `approve:`.
- `flow=session` вне `awaiting_spec` — прежний вывод без `flow=`, `stack=`,
  `spec:`, `approve:`.
- `stack_run` set, card нет → `stack: missing` + warning, exit 0; битый card →
  `stack: invalid` + warning, exit 0.
- `awaiting_spec` stack-карточка не дублирует `approve:` (один блок).
- `--board` остаётся read-only: без миграции, без `.deus`, без событий.
- `--board-graph` работает на v7 без обязательных `flow`/`stack_run`; v6
  read-only не ломается.

**Не входит:** запись событий, миграция, новые обязательные поля графа.

### Как?

1. Добавить read-only получение card phase/missing в `showBoard`.
2. Развести рендер stack/session, убрать дубли `approve:`.
3. Тесты:
   - stack-карточка: `flow=`, `stack=<phase>`, `stack_run=`, `spec:`,
     `approve:` присутствуют; session вне `awaiting_spec` — отсутствуют;
   - session `awaiting_spec`: phase-1 блок и `approve:` сохранены, `flow=`/
     `stack=`/`spec:` отсутствуют;
   - stack `awaiting_spec`: `flow=`/`stack=`/`spec:` + ровно один `approve:`;
   - `stack_run` без card → `stack: missing`, exit 0;
   - битый card → `stack: invalid`, exit 0;
   - `--board` не меняет `user_version`, не создаёт `.deus`/файлы;
   - v6 read-only: задачи печатаются, `user_version` не меняется;
   - `--board-graph` на v7 строится; JSON не требует flow/stack_run.

### Зависимости и деградация

- Зависит от C2/C3/C9 (реальные состояния).
- Деградация: отсутствие/битый card — предупреждение, не падение; read-only
  сохраняется.
- Откат: убрать stack-строки; phase-1 вывод восстанавливается.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/cli-board.test.ts src/__tests__/v2/board-graph.test.ts` — 0.
- `npm run typecheck` — 0.

### Definition of Done

`--board` показывает stack-состояние по SPEC §7.4, session-вывод (включая
`approve:` у `awaiting_spec`) не изменился, read-only и v6/v7 покрыты тестами.

Status: [x] done — 2026-12-07 (stack `flow/stack/stack_run/spec/approve`, session phase-1 без изменений, `stack: missing|invalid` warning exit 0, read-only v6/v7; cli-board+board-graph 97 tests + typecheck 0)

---

## C11. Документация и инварианты 2a

Type: mechanical
Files: `src/v2/README.md`, `SYSTEM_INVARIANTS.md`

### Зачем?

После v7 старые утверждения «колонок `flow`/`stack_run` нет» станут ложью.
Нужно зафиксировать поведение 2a, границы и staging-останов, не обещая 2b/2c.

### Что?

- `src/v2/README.md`:
  - схема v7: `flow`/`stack_run`, миграция, backup, read-only v6;
  - `--board-flow`/`set-flow`/`reset-stack`/`spec-ready` stack-карточки;
  - `card.json` путь и поля; порядок старта; resume/cross-run/reset;
  - **recovery:** stack-карточки в `running` не блокируются вслепую —
    `awaiting_spec` паркуется, missing-card с пустым каталогом возвращается в
    `backlog`, артефакты/битый card → `blocked`; `reset-stack` одной командой
    даёт `backlog`+`NULL`;
  - **phase/status:** `blocked/failed/interrupted` — статусы, не фазы;
    post-retry нормализуется в `running`; `waiting` только при `awaiting_spec`;
  - `costKnown=false` для любой stack-карточки в 2a;
  - `--board` stack-строки; `approve:` сохраняется у session `awaiting_spec`;
  - явно: live `flow=stack|stack_strict` отклоняется до 2c; implementing/
    merge/cost — 2b/2c.
- `SYSTEM_INVARIANTS.md`:
  - обновить C15: v6 добавил `awaiting_spec`; v7 (2a) добавляет
    `flow`/`stack_run` отдельным rebuild;
  - новый раздел C16 «board phase 2a — durability + planning» с правилами
    v7/flow, card-checkpoint single writer + CAS, start ordering, hash guard,
    resume/recovery matrix, нормализация phase/status, staging-останов,
    `resetStack`, `costKnown=false`;
  - пометить, что cost reconciliation/external merge/live smoke дополнят C16 в
    2c.
- CLI help уже обновлён в C4/C10; дублировать не нужно.

**Не входит:** финальный C16 (2c), обещания implementing/merge, изменение
SPEC/архива phase 1.

### Как?

1. Обновить README-разделы board/stack.
2. Обновить C15 и добавить C16 (2a).
3. Проверить grep: нет утверждений «в v7 нет flow/stack_run»; все новые флаги
   описаны; нет слов «merge stack-карточки работает».
4. `git diff --check` — 0.

### Зависимости и деградация

- Зависит от C1–C10 (документируется реальное поведение).
- Деградация: если поведение изменится в C12, текст правится до verify.
- Откат: вернуть доки к phase 1; код 2a не затрагивается.

### Как проверить?

- `grep -n "flow\|stack_run\|card.json\|reset-stack\|spec-ready" src/v2/README.md SYSTEM_INVARIANTS.md` — новые разделы на месте.
- `git diff --check` — 0.

### Definition of Done

Доки описывают ровно 2a, старые v6-утверждения исправлены, 2b/2c не обещаны.

Status: [x] done — 2026-12-07 (README: v7/flow/stack_run, card.json/start order/recovery/staging/costKnown; C15 обновлён, C16 2a добавлен; `git diff --check` + typecheck 0)

---

## C12. Верификация 2a и evidence

Type: mechanical
Files: `.context/code-verification-report-board-phase2a.md` (новый отчёт; код не меняется, кроме исправлений по найденным дефектам в рамках 2a)
Status: [x] done — 2026-12-07 (2a verified: 980/980 tests, 412 targeted, typecheck 0, diff-check 0; evidence `.context/code-verification-report-board-phase2a.md`)

### Зачем?

DoD 2a — это зелёные проверки §11 с пометкой `(2a)`, а не
«должно работать». Нужен единый прогон и записанное evidence.

### Что?

- Прогнать:
  - `npm run typecheck`;
  - `npm test` (полный набор);
  - `git diff --check`;
  - точечные наборы C1–C11.
- Проверить руками/тестами:
  - `flow=session` не изменился;
  - v6 read-only не мигрирует;
  - `--board`/`--board-graph` не создают `.deus` и не делают платных вызовов;
  - live-CLI `--board-flow stack|stack_strict` → `invalid_input`;
  - **R1 e2e:** оба crash-окна (attach↔card, card↔awaitSpec) через
    `runCodingTeam` дают park/backlog, а не вечный `blocked`; recovery не
    создаёт сессию;
  - **restore→resume:** SPEC изменён → `blocked`; байты восстановлены →
    retry/resume → planner запускается, новой paid-сессии до восстановления нет;
  - **m2:** session-карточка рядом со stack-карточкой с неизвестным assignee
    выполняется, прогон не падает;
  - **m5:** `stack + maxCost` → exit 1 (`cost_not_ready`), не exit 0;
  - `costKnown=false` для любой card-stack-карточки;
  - ни один тест не создаёт реальную сессию/расход.
- Записать в `.context/code-verification-report-board-phase2a.md`: команды,
  exit-коды, покрытые пункты §11.1/§11.2/§11.3/§11.4/§11.6 (2a), отклонения.
- Если найден дефект — исправить в рамках соответствующей карточки, не
  расширяя scope; после фикса повторить прогон.

**Не входит:** live smoke (2c), cost reconciliation (2c), внешний merge (2b).

### Как?

1. Запустить команды, сохранить вывод/exit-коды.
2. Сверить с §11 (2a) построчно.
3. Записать отчёт и список открытых 2b/2c-пунктов.

### Зависимости и деградация

- Зависит от C1–C11.
- Деградация: красный тест блокирует закрытие 2a; отчёт фиксирует причину.
- Откат: не требуется (только отчёт); при провале — вернуть карточку в работу.

### Как проверить?

- `npm run typecheck` — exit 0.
- `npm test` — exit 0.
- `git diff --check` — exit 0.
- `test -f .context/code-verification-report-board-phase2a.md` — есть.
- `git status --short` — нет неожиданных файлов вне 2a.

### Definition of Done

Все проверки 2a зелёные, evidence записан, отчёт перечисляет покрытые пункты
SPEC §11 и явно оставляет 2b/2c.

---

## 3. Не входит в 2a: 2b/2c

Указатель: SPEC §3.4 «2a явно не включает», §3.2 staging, §11 пометки этапов.
Отдельные `PLAN.md` для 2b/2c появятся после verify предыдущего этапа.

**2b — implementing + external merge:**

- внутренние карточки, `currentCard`, `cardRework`, `cardPlanRework`,
  `gateAttempt`, `cardEscalated`;
- implementer/verifier/closing-сессии, внутренний gate/verifier/closing;
- hash guard перед implement/closing и внешним commit/merge;
- worktree/attempt-правило resume, safe-boundary `cancel` во время running;
- внешний `commit`/`merge`/post-merge gate/`submit`/`accept` для stack-карточки,
  изоляция провала двух stack-карточек;
- удаление staging-останова C9 (продолжение implementing вместо `blocked`).

**2c — cost + live evidence:**

- pending/complete ledger, `card.json` ↔ `team.json` reconciliation,
  `appliedUsageKeys`, per-agent budget mini-stack, unknown/cap;
- preflight всех ролей и implementer-модели;
- включение live-CLI `flow=stack|stack_strict` после cost-гейта;
- live smoke и финальный `SYSTEM_INVARIANTS.md` C16.

**Вне phase 2 (SPEC §3.3):** conductor, missions, visual UI, V1 DAG,
параллельные внутренние карточки, per-card merge, auto-accept, auto-merge.

---

## Rework 1 (2026-12-07)

Источник: `.context/plan-review-report-phase2a.md`. Карточек по-прежнему 12.

| Finding | Статус | Где изменено |
|---|---|---|
| **R1** recovery блокирует stack до C8/C6 | **fixed** | §1.4 шаг 0, §1.5 recovery-абзац, §1.6, C8 «Что»/«Как?»/тесты/DoD: park `awaiting_spec`, missing-card → block+retry → `backlog`, артефакты/битый → `blocked`, оба окна e2e через `runCodingTeam` |
| **M1** `phase`/`status`, retry, staging | **fixed** | §1.3 I8/I15, C3 validate, C6 phase/status-модель и нормализация, C7 pass = `implementing/blocked` одной записью, C8/C9 тесты crash и retry |
| **M2** `spec-ready`/`cancel` без guard/CAS | **fixed** | C5 гард board-статуса до записи + CAS, C4 гард cancel (`running/claimed/review` запрещены) + CAS, C3 `approveSpec` отвергает `cancelled`, §1.3 I14 |
| **M3** `reset-stack` оставляет `blocked` | **fixed** | C2 `Board.resetStack` (одна транзакция → `backlog`+`NULL`), C4 команда, C9 reset-последовательность, §1.2 матрица `blocked|NULL|old card` |
| **M4** нет approval для implementing+ | **fixed** | C3 `validateCard`: approval для `planning…closing`, plan с `plan_review`, тесты по фазам |
| **M5** discover не принимает артефакты | **fixed** | C6 adoption `discover-attempt`/SPEC/questions без сессии; противоречия → `blocked`; тесты crash после artifact/SPEC/questions |
| **m1** `set-flow` без probe | **fixed** | C4 read-only probe + проверка card; тест «`.deus` не создан» |
| **m2** `planTeamTasks` валит stack | **fixed** | C8 guard до `taskSettings`, `planTeamTasks` пропускает stack в 2a; тест session+stack с неизвестным assignee |
| **m3** нет restore→resume | **fixed** | C7 тест: mismatch → blocked, восстановление байтов → planner запускается; C12 |
| **m4** `costKnown` fail-open | **fixed** | §1.3 I10, C9 `costKnown=false` для любого card-stack, тест пустого ledger |
| **m5** `maxCost+stack` тихий exit 0 | **fixed** | C8 `error cost_not_ready`, team exit 1, тест; C12 |
| **m6** C10 конфликт `approve:` | **fixed** | C10: `approve:` у любой `awaiting_spec`; stack добавляет `flow/stack/spec`; тесты обеих веток |
| **m7** `approveSpec` сбрасывает phase | **fixed** | C3: при существующем approval — verify hash и no-op без записи phase/status; тест на `implementing` |
| **m8** C6 без title/goal | **fixed** | C6 `taskText = title+goal` в architect/planner prompts; тест prompt |

**Rejected:** нет. **SPEC-DEFECT:** нет; A1 (Board не читает файлы) закрыт
CLI-проверкой card для текущего `stack_run` в C4 без изменения SPEC.

---

## Rework 1b (2026-12-07, authorized)

Источник: `.context/plan-review-report-phase2a.md`, раздел `Re-review`.
Карточек по-прежнему 12; scope 2a не менялся.

| Finding | Статус | Где изменено |
|---|---|---|
| **R2** missing-card recovery: `block`+`retry` двумя транзакциями | **fixed** | C2 `Board.recoverStack` (одна транзакция `running|blocked → backlog`, `stack_run`/`attempt` сохранены, событие `task/stack-recovered`, idempotent no-op); C8 recovery использует его, видит `blocked+stack_run+no card`; §1.3 I13, §1.4 шаг 0, §1.5/§1.6; тесты C2 и C8 (а)–(г) |
| **n1** `blocked|NULL|old card` ссылался на reset-stack | **fixed** | §1.2: строка теперь про `detachStackRun`, reset-stack документирован как `backlog+NULL` |
| **n2** приоритет `maxCost`/runtime не задан | **fixed** | C8 deterministic order: flow/runtime gate → `invalid_input`; затем `maxCost` → `cost_not_ready`; `skipped` только для `phase=implementing`/гонок; тест приоритета |
| **n3** fresh DB проходит v6-rebuild | **fixed** | C1: `PRAGMA table_info` до версионных веток, `version > 0 && version < 6`, v7-rebuild только при отсутствии `flow`; тест «rebuild-count=0 до/после v6-ветки» |

**Rejected:** нет. В R2 `attempt` не увеличивается: recovery возвращает тот же
прогон до первой карточной сессии, а не новую попытку; `attempt+1` сломал бы
соответствие `card.attempt`/worktree.


