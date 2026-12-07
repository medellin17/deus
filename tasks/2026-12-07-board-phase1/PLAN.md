# PLAN: Доска идей — граф, заметка человеку и пауза «ждёт спеку» (phase 1)

> Task: `2026-12-06-board-ideas`
> Status: accepted — phase 1
> Review: pass — `.context/plan-review-report-phase1-2.md`
> SPEC: [`SPEC.md`](SPEC.md) — `Status: confirmed`, `Scope: phase 1 — board core`,
> подтверждён 2026-12-06
> Deferred: мини-стек — phase 2, см. раздел «Deferred: phase 2»
> Дата: 2026-12-06
> Baseline: HEAD `60c3c8f`
> Порядок: C1 → C2 → C3 → C4 → C5 → C6 → C7 → C8 → C9

## Rework phase 1 (2026-12-06)

Правки по `.context/plan-review-report-phase1.md`: один Major и пять Minor.
Мини-стек и Q1/Q3/Q4/Q5 не переоткрывались.

| Пункт | Что изменено | Где |
|---|---|---|
| Major 1 | один `listTeamTasks(source, teamId)` без `limit: 1_000`; им пользуются `selectReadyTasks`, `planTeamTasks` и graph-путь; потолок 1000 снят осознанно; parity-тест на 1001 задаче | C1, C2, C6, §1.3, §1.4, §1.8 |
| Minor 2 | тест `--board-message` на `awaiting_spec`: статус не меняется, событие есть, заметка в блоке | C5 |
| Minor 3 | `readyTasks(tasks, { now })` без `taskIds`/`TeamError`; валидация `not_found` остаётся в `selectReadyTasks` | C1, §1.4 |
| Minor 4 | v4-путь: `model` добавляет `ensureBoardTaskColumns` до v6-rebuild; копируется как есть; тест `model IS NULL` | C4, §1.5 |
| Minor 5 | разведены stack-фаза `run.json.phase=awaiting_spec` и board-статус `awaiting_spec`; backup `board.db` в README | C8 |
| Minor 5b | parity на реальной v6-доске с `awaiting_spec` | C7 |

## Финализация phase 1 (2026-12-06)

Закрытие трёх новых Minor из `.context/plan-review-report-phase1-2.md`
(VERDICT: pass, 0 Critical, 0 Major). Мини-стек и Q1/Q3/Q4/Q5 не
переоткрывались, карточки C1–C9 по существу не менялись.

| Пункт | Решение | Где |
|---|---|---|
| N1 (`team.ts` / потолок 1000) | Сузили инвариант до ready-пути: `selectReadyTasks`, `planTeamTasks` и `awaitingSpec`-счётчик идут через `listTeamTasks` без потолка; существующая `waiting`-очередь (`team.ts:1683`) и review/recovery-выборки сохраняют `limit: 1_000` — это не ready-parity и вне phase 1. `awaitingSpec` в C6 теперь тоже через `listTeamTasks`, а не прямой `board.list` | §1.3, §1.4, §1.7, §1.8, C6, C8, §3, §4 |
| N2 (CLI `awaiting_spec=<n>`) | Печать назначается C6: добавлен `src/v2/cli.ts` в Files, проверка stdout `awaiting_spec=<n>` и exit 2 — в `cli-team.test.ts`. C7 печать не дублирует | C6, C7 |
| N3 (C1 `dependsOnValid`) | Поле остаётся обязательным; `src/__tests__/v2/lead.test.ts` добавлен в Files C1, фикстуры `BoardTask` обновляются | C1, §3 |

## 0. Scope

Phase 1 — board core, ровно то, что подтверждено в SPEC §0:

1. read-only граф доски с общим ready-предикатом, слоями, mermaid, JSON и
   диагностикой;
2. человеческая заметка `task/human-message`, которая переживает `retry` и
   попадает в промпт следующей попытки;
3. ручная пауза `awaiting_spec` на доске, схема v6, `await-spec`/`spec-ready`,
   корректный итог team и блок в `--board`;
4. документация, инварианты и полная верификация.

Мини-стек, его lifecycle, стоимость, approval/checkpoint и связанные решения
Q1/Q3/Q4/Q5 — **не карточки этого плана**. Они собраны в разделе
«Deferred: phase 2» и не входят в карту зависимостей.

Не входит также: шаг 4 (gate после мержа N фич), миссии/conductor, V1 DAG,
визуальный UI, параллельные внутренние карточки, автоматический `accept`,
платные live-прогоны без подтверждения бюджета.

## 1. Design brief

### 1.1. Порядок и стратегия

Порядок задан SPEC §4: граф → заметка → пауза. Каждая следующая карточка
опирается на уже проверенный факт, а не на догадку.

| Этап | Карточки | Что появляется | Схема БД |
|---|---|---|---|
| Граф | C1–C2 | общий ready-helper, чистый builder, text/mermaid/JSON, CLI | нет |
| Заметка | C3 | `task/human-message`, `promptFor`, заметки в `--board` | нет |
| Пауза | C4–C6 | v6, `awaiting_spec`, переходы, team-итог | v5→v6 |
| CLI | C7 | `await-spec`/`spec-ready`, help, взаимоисключения | нет |
| Закрытие | C8–C9 | README/C15, полная верификация | нет |

Карточки выполняются последовательно одним исполнителем: C3 технически не
зависит от C1–C2, но порядок SPEC сохраняется; параллельный запуск не
планируется и карточки не проектируются как параллельные.

### 1.2. Состояние

`BoardStatus` после v6:

```text
backlog | claimed | running | review | done | blocked | cancelled | awaiting_spec
```

Разрешённые переходы phase 1 (кроме существующих):

| Из | Действие | В | Кто | Событие |
|---|---|---|---|---|
| `backlog` | `await-spec` | `awaiting_spec` | человек | `task/awaiting-spec` |
| `awaiting_spec` | `spec-ready` | `backlog` | человек/лид | `task/spec-ready` |
| `awaiting_spec` | `cancel` | `cancelled` | человек/лид | `task/cancelled` |

- Парковка только из `backlog`: `running`/`claimed` → `awaiting_spec` требуют
  владельца lease и относятся к phase 2; в phase 1 это `invalid_transition`.
- `awaiting_spec` не имеет claim/lease/execution: пауза не держит worktree.
- `spec-ready` — status-only: `attempt` не меняется, `result_summary`/artifacts
  не трогаются, claim/lease/execution_ref очищаются, если остались.
- Существующие переходы `backlog → claimed → running → review → done/blocked`
  не меняются.

### 1.3. Инварианты и где проверяются

| Инвариант | Где проверяется |
|---|---|
| Граф и `selectReadyTasks` используют один ready-предикат и один список задач команды (`listTeamTasks`, без потолка 1000); ready-множества и порядок совпадают | C1 parity (в т.ч. 1001 задача); C7 parity на v6-доске |
| Ready/planning-путь team и граф видят все задачи команды: `selectReadyTasks`/`planTeamTasks` и `awaitingSpec`-счётчик идут через `listTeamTasks` без потолка; существующие `waiting`/review/recovery-выборки сохраняют `limit: 1_000` — это не ready-parity и вне phase 1 | C1 `listTeamTasks` на 1001; C6 `awaitingSpec` >1000; §1.8 |
| `awaiting_spec` не ready по построению (ready — allowlist `backlog`/просроченный `claimed`) | C1 unit на предикат; C7 CLI-тест после v6 |
| Битый `depends_on_json` не считается пустой зависимостью в ready **и** в `claim` | C1: `dependsOnValid=false`, strict parse; C2: diagnostic + exit 1 |
| `awaiting_spec` не берётся team, не входит в `waiting`, не делает run `succeeded` | C6 team-тесты |
| `recordStatus` не маскирует ошибку: `interrupted → failed → waiting` | C6: awaiting + error → `failed`, exit 1 |
| Заметка не меняет статус и не читается из раннерских `task/message` | C3 integration `block → message → retry` |
| `spec-ready` бесплатен и status-only: без модели, сессии, прогона, файла, hash, approval; `attempt` не меняется | C5 board-тест; C7 CLI-тест |
| Один writer: статусы/события — только `Board`; `SPEC.md` пишет человек, доска его не читает | C5, C7; границы §1.4 |
| Миграция v5→v6 атомарна и идемпотентна; v4→v6 проходит; v5 читается read-only без миграции | C4 тесты |
| В v6 нет полей мини-стека; `PRAGMA table_info` не содержит лишних колонок | C4 тест |
| Граф read-only: не создаёт `.deus`, не мигрирует, не пишет события | C2, C9 smoke |
| Текущий team-путь (одна карточка = одна executor-сессия, gate/merge/accept) не меняется | C6 regression-тесты |

### 1.4. Границы модулей

| Модуль | Контракт | Кто пишет |
|---|---|---|
| `src/v2/board-ready.ts` (новый) | чистый ready-предикат/сортировка + `listTeamTasks(source, teamId)` без SQL; источник — структурный `{ list }`; без импорта `board.ts`/`team.ts` | чистая функция |
| `src/v2/board-graph.ts` (новый) | `buildTeamGraph`, text/mermaid/JSON-рендеры; без БД | чистая функция + рендер |
| `src/v2/board.ts` | статусы, переходы, события, `dependsOnValid`, `awaitSpec`, `markSpecReady`, `addHumanMessage`/`humanMessages` | единственный writer статусов/событий |
| `src/v2/store.ts` | схема v6, миграция, владелец `board.db` | единственный writer схемы |
| `src/v2/team.ts` | делегирует ready-helper (без копии), `promptFor` с человеческими заметками, счётчик `awaitingSpec` | внешний runner |
| `src/v2/cli.ts` | флаги, режимы, группировка, JSON графа, exit codes | тонкий adapter |
| `src/v2/README.md` | новые флаги, статус, v6, коды | документация |
| `SYSTEM_INVARIANTS.md` | новый C15 «board ideas phase 1» | документация |

`board.ts` не знает о stack-фазах и не читает `SPEC.md`. `board-graph.ts` не
пишет в БД. `team.ts` не дублирует ready-логику: ready-путь (`selectReadyTasks`,
`planTeamTasks`) и `awaitingSpec`-счётчик берут задачи через `listTeamTasks`, без
прямого `board.list`. Существующие `waiting`/review/recovery-выборки сохраняют
`limit: 1_000` и остаются вне phase 1 — это не ready-parity. `board-ready.ts` не
импортирует `board.ts`/`team.ts`: `listTeamTasks` принимает структурный источник
`{ list(filter) }`, а `TeamError`, `taskIds`/`not_found` остаются в `team.ts`.

### 1.5. Миграция v5→v6

- `SCHEMA_VERSION = 6`; новая база создаётся сразу как v6.
- Пересобрать `board_tasks` (SQLite не меняет CHECK через `ALTER`): новая
  таблица с CHECK, включающим `awaiting_spec`; скопировать все строки; удалить
  старую; переименовать; пересоздать все индексы, включая уникальный частичный
  `idx_board_tasks_execution`.
- Одна транзакция `BEGIN IMMEDIATE`; `user_version = 6`.
- Новых колонок нет. `PRAGMA table_info(board_tasks)` на v6 не содержит полей
  мини-стека — это проверяется тестом, а не комментарием.
- На v4 колонки `model` нет; `migrate` вызывает `ensureBoardTaskColumns` до
  версионной ветки (`store.ts:240`), поэтому v6-rebuild идёт **после**
  добавления колонки и копирует `model` как есть (на v4-пути — `NULL`).
- Идемпотентно: повторное открытие v6 ничего не делает; v5→v6 и v4→v6 проходят;
  `model`, `attempt`, `execution_ref`, события и команды сохраняются.
- Read-only v5: `--board`/`--board-graph` не мигрируют, читают через `SELECT *`.
- In-place downgrade не поддерживается; перед первой миграцией рабочей БД —
  копия `board.db` (процедура для пользователя — в README, C8).

### 1.6. Бюджет сложности

- Граф — один новый модуль (~200–300 строк по SPEC §8.6) + helper; без SQL
  внутри, без DAG-движка.
- Заметка — один тип события; без новой таблицы, без wake/outbox/бюджета.
- Пауза — rebuild одной таблицы, один статус, два человеческих перехода; без
  нового уровня иерархии и без второго источника истины.
- Не добавляем: новые таблицы, отдельную БД для спек, визуальный UI, поля
  мини-стека «на будущее».

### 1.7. Альтернативы, влияющие на нарезку

| Развилка | Выбрано | Почему не иначе |
|---|---|---|
| Граф: копия предиката или общий helper | `board-ready.ts` + parity-тест | копия неизбежно разойдётся с `selectReadyTasks`; parity — главный критерий SPEC |
| Граф: модуль с БД или чистый builder | чистый builder + тонкий CLI | тестируется без SQLite; read-only гарантируется конструкцией |
| Заметка: `task/message` + признак или новый тип | `task/human-message` | раннерские `gate failed: …` уже пишутся в `task/message`; фильтр по payload легко забыть |
| Пауза: `blocked` + stage или новый статус | `awaiting_spec` | `blocked` — провал, пауза — штатное состояние; два источника истины хуже rebuild |
| `spec-ready`: файл/approval или status-only | status-only, `attempt` не меняется | файловое состояние и approval — lifecycle мини-стека (phase 2); phase 1 не владеет `SPEC.md` |
| Путь к SPEC на доске | не хранить и не печатать | нет writer'а и source of truth; человек пишет спеку внешне |
| Поля мини-стека в v6 | не добавлять | мёртвое поле без writer'а подразумевает поведение, которого нет |
| Список задач для ready-пути team и графа | один `listTeamTasks(source, teamId)` без `limit` | потолок 1000 делает ready-множества разными на большой доске; снятие потолка — осознанное изменение ready-пути team, иначе parity недостижим |

### 1.8. Ready parity и потолок 1000

`selectReadyTasks` (`team.ts:408`) и `planTeamTasks` (`team.ts:277`) сейчас
читают `board.list({ teamId, limit: 1_000 })`, а граф по SPEC §5.1 получает всю
доску (`board.list({ teamId })`, `board.ts:821-846`). На доске >1000 задач
ready-множества расходятся: done-зависимость или ready-задача за потолком видны
графу, но не team.

Решение: один `listTeamTasks(source, teamId)` в `board-ready.ts` без `limit`;
его используют `selectReadyTasks`, `planTeamTasks`, graph-путь (C2) и
`awaitingSpec`-счётчик (C6). Потолок 1000 снимается для ready/planning/`awaitingSpec`
пути: там team видит все задачи команды. Это осознанное изменение поведения,
потому что иначе parity «граф = `selectReadyTasks`» недостижим, а доска с `prune`
30/90 дней реально может перейти 1000. Существующая `waiting`-очередь team
(`team.ts:1683`) и review/recovery-выборки сохраняют `limit: 1_000`: они не
участвуют в ready-parity, план их не трогает. Инвариант проверяется C1 на 1001
задаче и C7 на реальной v6-доске с `awaiting_spec`.

## 2. Карта зависимостей

| Карточка | Зависит от | Разблокирует |
|---|---|---|
| C1 | — | C2 |
| C2 | C1 | C7, C8 |
| C3 | — (порядок после C2) | C7, C8 |
| C4 | — (порядок после C3) | C5 |
| C5 | C4 | C6, C7, C8 |
| C6 | C5 | C7, C8 |
| C7 | C2, C3, C5, C6 | C8 |
| C8 | C1–C7 | C9 |
| C9 | C8 | — |

Циклов нет. Каждая карточка — один заход одного исполнителя.

---

## C1. Граф: общий ready-предикат и builder

Status: [x] done — 2026-12-06 (parity включая 1001, strict `depends_on`, claim fail-closed)

Type: exploratory
Files: `src/v2/board-ready.ts` (новый), `src/v2/board-graph.ts` (новый), `src/v2/board.ts`, `src/v2/team.ts`, `src/__tests__/v2/board-graph.test.ts`, `src/__tests__/v2/team.test.ts`, `src/__tests__/v2/board.test.ts`, `src/__tests__/v2/lead.test.ts`

### Зачем?

`--board-graph` обязан показывать ровно тот граф, который исполняет team.
Сейчас ready-предикат живёт внутри `selectReadyTasks` (`team.ts:403-439`), а
`depends_on_json` парсится с молчаливым `[]` (`board.ts:234-240`,
`board.ts:272`). Копия логики в графе неизбежно разойдётся; битая зависимость
не должна выглядеть как отсутствующая. Вдобавок `selectReadyTasks` и
`planTeamTasks` читают только первые 1000 задач (`team.ts:408`, `team.ts:277`),
а граф — всю доску: на большой доске ready-множества расходятся. Поэтому один
должен быть и список задач команды.

### Что?

- Новый чистый модуль `src/v2/board-ready.ts`:
  - входной тип `ReadyCandidate` — `id`, `status: string`, `dependsOn`,
    `dependsOnValid`, `leaseUntil`, `priority`, `createdAt`. `status` — строка,
    потому что ready — это allowlist: ready только `backlog` и `claimed` с
    истёкшим lease; любой новый статус (включая `awaiting_spec`) не ready по
    построению, без правки предиката;
  - `listTeamTasks(source, teamId)` — **единственный** источник списка задач
    команды: `source.list({ teamId })` без `limit`; источник — структурный
    `{ list(filter) }`, без импорта `board.ts`/`team.ts` и без SQL. Им
    пользуются `selectReadyTasks`, `planTeamTasks` и graph-путь C2;
  - `isReady(candidate, byId, now)`: все `dependsOn` существуют и `done`,
    `dependsOnValid === true`; иначе `false`;
  - `readyTasks(tasks, { now })`: тот же порядок, что сейчас — `priority` desc,
    `createdAt` asc; принимает **уже выбранных** кандидатов, не валидирует
    `taskIds` и не бросает `TeamError` (Minor 3);
  - `sortReady(tasks)` — только сортировка.
- Строгий разбор `depends_on_json`: `BoardTask` получает
  `dependsOnValid: boolean` (или эквивалент); `[]` отличается от «не
  распарсилось / не массив». Поле обязательное (не optional): полный литерал
  `BoardTask` в `src/__tests__/v2/lead.test.ts:15-32` обновляется под
  обязательный `dependsOnValid`; typecheck — гейт.
- `selectReadyTasks`: `all = listTeamTasks(board, teamId)`; `byId`/`done` — по
  нему; валидация `taskIds` с `TeamError("not_found", …)` остаётся здесь;
  кандидаты передаются в `readyTasks(tasks, { now })`. На битом JSON задача не
  ready (fail-closed).
- `planTeamTasks` получает задачи тем же `listTeamTasks` (без `limit`); фильтр
  `backlog`/`claimed`/`review` не меняется.
- **Изменение поведения team:** потолок 1000 снимается, `--team-run` видит все
  задачи команды. Это осознанно: иначе ready-множества графа и
  `selectReadyTasks` не могут совпасть (см. §1.8).
- `Board.claim` использует тот же strict parse: при `dependsOnValid === false`
  бросает `invalid_transition` до проверки зависимостей, а не трактует битый
  JSON как `[]`.
- Новый `src/v2/board-graph.ts`, чистый builder:
  - `buildTeamGraph({ team, tasks, now })` возвращает узлы, рёбра, слои,
    `ready`, `waiting`, `unresolved`, `cycles`, `missingDependencies`,
    `invalidDependencies`, `diagnostics`;
  - узел: `dependsOn` в исходном порядке, `dependencies[]` как
    `{ id, status, present }`, `edges` — только существующие рёбра;
  - слои: `layer = 0` без существующих зависимостей, иначе
    `1 + max(layer(dep))`; отсутствующая/битая зависимость или цикл →
    `layer = null`, `unresolved = true`; потомки unresolved тоже unresolved;
  - циклы: SCC (Tarjan или эквивалент), каждый цикл — массив ID в порядке
    обхода, self-loop — один ID; остальной граф строится, цикл не вешает вывод;
  - `waiting` — `backlog` с существующими, но не `done` зависимостями (не
    путать с `waiting` итога team).
- `board-graph.ts` не открывает БД и не вызывает `board.list`: массив `tasks`
  для `buildTeamGraph` берётся только из `listTeamTasks` на границе C2.

**Не входит:** text/mermaid/JSON-рендер и CLI (C2), миграция и статус
`awaiting_spec` (C4–C5), любые изменения team кроме делегирования предиката и
единого `listTeamTasks`.

### Как?

1. Прочитать `selectReadyTasks`, `Board.list`, `toTask`, `parseJson`; выписать
   текущую семантику в характеризационные тесты до выноса.
2. Добавить строгий разбор `depends_on_json` и `dependsOnValid`; проверить, что
   `createTask`/`add`/`prune` не создают битых значений; обновить фикстуры
   `BoardTask` в `lead.test.ts` под обязательный `dependsOnValid`.
3. В `Board.claim` заменить молчаливый `parseJson(..., [])` на strict parse:
   битый JSON → `invalid_transition`, статус и lease не меняются.
4. Добавить `listTeamTasks` в `board-ready.ts`; `selectReadyTasks` и
   `planTeamTasks` получают задачи только через него (без `limit: 1_000`).
   Валидация `taskIds`/`not_found` остаётся в `selectReadyTasks`; graph-путь C2
   использует тот же helper.
5. Реализовать `buildTeamGraph`: узлы, зависимости, слои, unresolved, SCC,
   missing/invalid диагностику.
6. Тесты:
   - parity: `buildTeamGraph(...).ready` === `selectReadyTasks(board, teamId)` по
     ID и порядку на доске с `done`/`backlog`/`blocked`/просроченным `claimed`;
   - parity на 1001 задаче: 1000+ задач с более высоким приоритетом, а
     `done`-зависимость и зависимая ready-задача — за старым потолком (низкий
     приоритет, разные `priority` для детерминированного порядка);
     `buildTeamGraph(...).ready` === `selectReadyTasks` по ID и порядку,
     ready-задача за потолком есть у обоих, `nodes[].ready=true` у неё;
     отдельно `listTeamTasks` на 1001 возвращает все 1001 задач;
   - живой `claimed` не ready; просроченный lease ready; `backlog` с
     `awaiting_spec`-подобным статусом не ready (unit на `ReadyCandidate` со
     `status: "awaiting_spec"`);
   - `done`-зависимость делает `backlog` ready; не-done — нет;
   - self-loop и A↔B: `cycles`, `layer=null`, `unresolved=true`, остальные узлы
     на месте;
   - missing dependency и битый JSON: `unresolved`, диагностика, не ready;
   - `Board.claim` на задаче с битым `depends_on_json` → `invalid_transition`,
     статус не меняется, lease не создаётся;
   - слои на цепочке и ромбе; `waiting` не включает unresolved.

### Зависимости и деградация

- Зависит от: нет.
- Деградация: битый JSON — явная диагностика, не `[]`; отсутствующая
  зависимость — не ready. Схема не нужна, v5-доска читается. Потолок 1000 снят
  для ready-пути: на доске >1000 `selectReadyTasks`/граф видят все задачи
  (осознанно, §1.8).
- Откат: вернуть предикат в `selectReadyTasks` и `limit: 1_000`, удалить
  `board-ready.ts`, `board-graph.ts` и `dependsOnValid`; C2 тогда не
  запускается.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/board-graph.test.ts` — 0, parity и
  edge cases выше.
- `node --import tsx --test src/__tests__/v2/team.test.ts src/__tests__/v2/board.test.ts src/__tests__/v2/lead.test.ts` — 0,
  поведение `selectReadyTasks`/`claim` на валидных досках не изменилось,
  фикстуры `BoardTask` компилируются.
- `npm run typecheck` — 0.

---

## C2. Граф: text/mermaid/JSON, CLI и фильтры

Status: [x] done — 2026-12-06 (text/mermaid/JSON, `--board-graph`/`--board-status`/`--json`, read-only, exit codes)

Type: mechanical
Files: `src/v2/board-graph.ts`, `src/v2/cli.ts`, `src/__tests__/v2/board-graph.test.ts`, `src/__tests__/v2/cli-board.test.ts`

### Зачем?

Нужен человеческий и машинный вид графа без записи в БД. CLI — тонкий adapter
над builder из C1; решения о слоях, циклах и ready уже приняты. Список задач
команды приходит только из `listTeamTasks` (C1), поэтому потолка 1000 в
graph-пути нет и готовый JSON совпадает с `selectReadyTasks` и на большой доске.

### Что?

- `renderGraphText(graph)` — стабильный формат SPEC §5.1: `team …`,
  `ready (n):`, `layer N:`, `waiting (n):` с подписью «ждёт зависимости»,
  `unresolved (n):`, `mermaid:`; скрытая фильтром зависимость помечается
  `<id> (hidden)`; пустая команда — `(no tasks)`.
- `renderGraphMermaid(graph)` — `flowchart TD`, ID узлов `n0`, `n1`, … (не
  сырые `bt-…`); метка `bt-… title (status)` с экранированием кавычек; ребро
  `dep --> task`; один блок на команду.
- CLI: `--board-graph [--board-team <name>] [--board-status <csv>] [--json]
  [--cwd <project>]`; взаимоисключающий с `--board`, `--board-task`,
  `--board-message`, `--team-run`, `--wake*`, `--swarm`.
- `--board-status` — CSV из
  `backlog,claimed,running,review,done,blocked,cancelled,awaiting_spec`;
  неизвестное значение — `error: invalid_input: …`, exit 1. Значение
  `awaiting_spec` допустимо в allowlist сразу, даже до появления строк: фильтр
  проекция, а не проверка схемы.
- `--board-team <name>` — фильтр по имени команды; неизвестная команда —
  `not_found`, exit 1; без флага — все команды.
- Данные: задачи каждой команды берутся только через
  `listTeamTasks(board, teamId)` (C1), без `limit`; `board-graph.ts` остаётся
  чистым builder'ом и получает готовый массив `tasks`.
- `--json` — единственный объект в stdout, сообщения/прогресс в stderr; схема
  SPEC §5.1: `version`, `generatedAt`, `boardCreated`, `teams[]` (nodes, edges,
  layers, ready, waiting, unresolved, cycles, missingDependencies),
  `diagnostics[]`. Полей мини-стека нет.
- Коды: валидный граф/пустая доска/нет фильтра — 0; цикл, missing dependency,
  битый JSON — 1 без стектрейса, остальной граф печатается; неизвестная
  команда/статус — 1.
- Нет доски: text `board: not created yet`, JSON `boardCreated:false`,
  `teams:[]`, exit 0. Нет совпадений по фильтру — `(no tasks match status …)`,
  пустые массивы, exit 0.
- Read-only: открыть доску read-only; не создавать `.deus`, не мигрировать v5,
  не писать события; `user_version` не меняется. Фильтр — проекция уже
  построенного графа: ready/layers/cycle считаются по полной доске, затем узлы
  без подходящего статуса убираются; `nodes[].ready` не меняется; `team.ready`
  содержит только видимые ready-узлы.

**Не входит:** новые правила слоёв/циклов (C1), запись событий, миграция,
`awaiting_spec`-строки (появятся после C4–C5).

### Как?

1. Добавить render-функции в `board-graph.ts`; JSON-объект собирается из
   `buildTeamGraph`, без второго источника истины.
2. В `CliOptions` добавить `boardGraph`, `boardStatus`, `boardGraphTeam`
   (или переиспользовать `boardTeam`); `json` уже есть.
3. Разобрать флаги; проверить взаимоисключения в `parseArgs` по образцу
   `--board`/`--board-task` (`cli.ts:534-556`).
4. `showBoardGraph(projectDir, options)`:
   - открыть доску read-only; при отсутствии — пустой вывод/JSON;
   - для каждой команды получить задачи через `listTeamTasks`, построить граф,
     применить фильтр как проекцию;
   - `--json` — `JSON.stringify` один раз в stdout; текст/диагностика — в stderr;
   - exit 1 при `cycles.length > 0` или диагностиках missing/invalid JSON.
5. Тесты:
   - JSON парсится `JSON.parse`; все ключи есть; `ready` совпадает с C1;
   - на 1001 задаче CLI `--json` `ready` совпадает с `selectReadyTasks` по ID и
     порядку (graph-путь идёт через `listTeamTasks`, а не через `limit`);
   - text: `team …`, `ready (n)`, `layer N`, `waiting`, `unresolved`; все рёбра
     присутствуют; скрытая зависимость — `<id> (hidden)`;
   - mermaid: `flowchart TD`, ID только `n0`, `n1`, …; все рёбра
     `dep --> task`; метки содержат title/status; кавычки экранированы
     (`\"`); self-loop/цикл не ломает парсер;
   - `--board-status blocked,review` скрывает остальные, ready-флаги узлов не
     меняются, скрытые зависимости не выглядят missing;
   - цикл/self-loop → exit 1 и `cycle: …`; JSON содержит `cycles`/diagnostic;
   - missing/invalid → exit 1; узел не ready;
   - нет БД/пустая доска → exit 0; `.deus` не создан; `user_version` не изменён;
   - v5-фикстура → `--board-graph` работает без миграции;
   - `--json` не смешивается с progress-логами (stdout — только JSON).

### Зависимости и деградация

- Зависит от C1 (builder, `dependsOnValid`, `listTeamTasks`).
- Деградация: cycle/missing/invalid — диагностика + exit 1, не молчание;
  отсутствие доски — exit 0; фильтр не меняет ready-флаги узлов.
- Откат: удалить флаги и render-функции; C1 остаётся внутренним helper.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/board-graph.test.ts src/__tests__/v2/cli-board.test.ts` — 0.
- `npm run typecheck` — 0.
- Ручной smoke на временной БД: `node --import tsx src/v2/cli.ts --board-graph
  --cwd <tmp>` и `--json | node -e 'JSON.parse(...)'`.

---

## C3. Заметка человеку: событие, промпт, `--board`

Status: [x] done — 2026-12-06 (`task/human-message`, `addHumanMessage`/`humanMessages`, `promptFor`, `--board-message`, заметки `--board`, `block → message → retry`)

Type: exploratory
Files: `src/v2/board.ts`, `src/v2/team.ts`, `src/v2/cli.ts`, `src/__tests__/v2/board.test.ts`, `src/__tests__/v2/team.test.ts`, `src/__tests__/v2/cli-board.test.ts`

### Зачем?

После `block` человек пишет указание, `retry` чистит `blocked_reason`/
`result_summary` (`board.ts:757-781`), а `promptFor` читает только
`task/reworked` (`team.ts:316-333`, `team.ts:356-397`). Следующая попытка не
видит, что именно просили поправить. Раннерские `task/message`
(`gate failed: …`) в промпт попадать не должны.

### Что?

- Новый тип события `task/human-message`, payload `{ text }`; актор —
  `--board-actor` (по умолчанию `main`). `task/message` остаётся за раннером.
- `Board.addHumanMessage(taskId, actor, text)`:
  - пустой текст — `invalid_input`, событие не пишется;
  - разрешён в любом статусе, включая `done`/`cancelled`/`awaiting_spec`;
  - статус/claim/lease не меняются; wake/outbox/бюджет не трогаются; сессия не
    создаётся.
- `Board.humanMessages(taskId, limit = 3)` — read-only выборка последних
  человеческих сообщений (для промпта и `--board`); полный текст хранится в БД.
- CLI `--board-message "<text>" --board-id bt-… [--board-actor me] [--cwd]`:
  - отдельный флаг, не вариант `--board-task`; взаимоисключающий с `--board`,
    `--board-task`, `--board-graph`, `--team-run`, `--wake*`, `--swarm`;
  - нет доски — `error: not_found: board is not created yet`, exit 1, доска не
    создаётся; проверка существования идёт read-only (`mustExist`) **до**
    writable-открытия; нет задачи — `not_found`; пустой текст — `invalid_input`.
- `promptFor`:
  - собирает rework-заметки **и** `task/human-message`; `task/message` не читает;
  - человеческие сообщения идут после rework-заметок, все вместе в блоке
    «предыдущая попытка / указания человека», **выше** `Цель:`;
  - в промпт — не больше 3 сообщений, каждое обрезается до 500 символов;
    обрезка только в промпте, не в событии;
  - `resultSummary` подставляется, только если нет ни rework-заметок, ни
    человеческих сообщений.
- `--board` для каждой задачи печатает до 3 последних `task/human-message`
  одной строкой `note [actor, createdAt]: text`; терминальные задачи тоже; при
  отсутствии заметок дополнительных строк нет; read-only.

**Не входит:** отправка в живую сессию, `messageTask`, wake/outbox, изменение
бюджета, новая таблица.

### Как?

1. `board.ts`: добавить `addHumanMessage`/`humanMessages`; `recordEvent` с
   `task/human-message`; ошибки через `BoardError`.
2. `cli.ts`: флаг `--board-message`, поле в `CliOptions`, разбор и
   взаимоисключения; вызов `addHumanMessage`; печать `task <id>: note added`.
3. `team.ts`: расширить `promptFor` контекстом `humanMessages`; helper
   `humanNotes(board, taskId, limit = 3)`; не смешивать с `reworkNotes`.
4. `showBoard`: для каждой задачи вызвать `humanMessages` и напечатать строки
   после основной строки; длинный текст сокращать до одной строки с `…`.
5. Тесты:
   - `--board-message` пишет ровно `task/human-message`, а `task/message` от
     раннера остаётся отдельным;
   - статус не меняется на `blocked`/`done`/`cancelled`; пустой текст/неизвестный
     id → exit 1, события нет;
   - `--board-message` без `.deus` → `not_found`, exit 1, `.deus`/`board.db`
     после ошибки **не созданы**;
   - integration: `block` → `--board-message` → `retry` → fake executor получает
     промпт, где заметка стоит до `Цель:`; `gate failed: …` из `task/message` в
     промпт не попал;
   - `--board` показывает до 3 заметок; после повторного открытия БД они на
     месте;
   - `--board-message` не создаёт сессию/wake/расход; `--board` read-only.

### Зависимости и деградация

- Зависит от: нет технических; порядок — после C2 по SPEC.
- Деградация: нет доски/задачи — явная ошибка, доска не создаётся; событие
  durable в `board_events`, схема не меняется.
- Откат: удалить метод/флаг и вернуть `promptFor` к `task/reworked` +
  `resultSummary`; убрать строки заметок из `--board`.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/board.test.ts src/__tests__/v2/team.test.ts src/__tests__/v2/cli-board.test.ts` — 0.
- `npm run typecheck` — 0.

---

## C4. Схема v6: только `awaiting_spec`

Status: [x] done — 2026-12-06 (SCHEMA_VERSION=6, rebuild `board_tasks` с CHECK+`awaiting_spec`, v5→v6 и v4→v6, read-only v5, индексы)

Type: exploratory
Files: `src/v2/store.ts`, `src/v2/board.ts`, `src/__tests__/v2/board.test.ts`

### Зачем?

SQLite не меняет CHECK через `ALTER`; `awaiting_spec` нельзя добавить в
существующую таблицу. Нужна атомарная идемпотентная миграция v5→v6, которая
сохраняет строки, `model`, `attempt`, `execution_ref`, события и индексы. V6
добавляет **только** статус: колонок мини-стека нет, иначе они были бы мёртвыми
и подразумевали поведение, которого нет.

### Что?

- `SCHEMA_VERSION = 6`; новая `SCHEMA` создаёт v6 сразу.
- `board_tasks.status CHECK` включает `awaiting_spec`; других изменений колонок
  нет. `PRAGMA table_info(board_tasks)` на v6 не содержит полей мини-стека.
- Миграция:
  - `BEGIN IMMEDIATE` (better-sqlite3 `.immediate()`);
  - v6-rebuild выполняется **после** `ensureBoardTaskColumns`: на v5 колонка
    `model` уже есть, на v4 её добавляет `ensureBoardTaskColumns` до версионной
    ветки, и rebuild копирует её как есть (`NULL` на v4-пути);
  - создать `board_tasks_new` с полным набором существующих колонок и новым
    CHECK;
  - скопировать все строки явным списком колонок, включая `model` (без
    `COALESCE`: после `ensureBoardTaskColumns` колонка существует);
  - удалить старую, переименовать, пересоздать все индексы, включая уникальный
    частичный `idx_board_tasks_execution`;
  - `user_version = 6`.
- Идемпотентность: `user_version === 6` → no-op; запись версии > 6 — понятная
  ошибка без миграции.
- Read-only v5: read-only открытие не мигрирует; `toTask` читает через
  `SELECT *`, отсутствующий `awaiting_spec` в данных — обычный статус.
- Новые поля не ломают старые `SELECT *`; downgrade не поддерживается.
- Перед миграцией рабочей БД — копия `board.db`; успешная миграция forward-only.
  Пользовательская процедура backup — в README (C8), не в карточке C4.

**Не входит:** переходы/события `awaiting_spec` (C5), CLI-группировка (C5/C7),
поля мини-стека (phase 2).

### Как?

1. Обновить `SCHEMA` и `SCHEMA_VERSION`. В `migrate` сохранить порядок:
   `SCHEMA` → `ensureWakeColumns`/`ensureBoardTaskColumns` → `migrateBoardTasksV6`,
   чтобы rebuild не читал несуществующую на v4 колонку `model`.
2. Написать `migrateBoardTasksV6(db)` внутри общей транзакции `migrate`:
   - `PRAGMA table_info(board_tasks)` → проверить текущую версию/колонки;
   - `CREATE TABLE board_tasks_new (...)` с CHECK, включающим `awaiting_spec`;
   - `INSERT INTO board_tasks_new (...) SELECT ... FROM board_tasks` с `model`
     в списке; на v4-пути значение `NULL`;
   - `DROP TABLE board_tasks; ALTER TABLE board_tasks_new RENAME TO board_tasks;`
   - пересоздать индексы (team/status, assignee, execution unique partial, lease).
3. `toTask`/`toTaskRecord` не требуют дефолтов для несуществующих колонок;
   убедиться, что `SELECT *` одинаково работает на v5 (read-only) и v6.
4. Тесты:
   - v5-фикстура с задачами, `model`, зависимостями, `execution_ref`, событиями
     → открыть → v6; строки/статусы/индексы/события на месте;
   - второй открыть → `user_version` и данные не изменились;
   - v4→v6: колонки `model` до миграции нет (`ALTER TABLE … DROP COLUMN model`,
     `user_version = 4`), после открытия она есть и значение `NULL`; старый
     v4-тест `board.test.ts:105-128` зелёный;
   - `PRAGMA table_info(board_tasks)` не содержит полей мини-стека; CHECK
     принимает `awaiting_spec`; `status='bogus'` → constraint error;
   - read-only v5: `--board`/`--board-graph` не меняют `user_version`;
   - `PRAGMA index_list(board_tasks)` содержит `idx_board_tasks_execution`.

### Зависимости и деградация

- Зависит от: нет (порядок после C3).
- Деградация: ошибка миграции откатывает транзакцию; успешная миграция
  forward-only, восстановление из копии `board.db`. Read-only v5 работает.
- Откат: вернуть v5-схему/версию и код; данные, уже пересобранные в v6, без
  копии не откатить — поэтому копия обязательна.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/board.test.ts` — 0, включая v5→v6,
  v4→v6, идемпотентность, индексы.
- `npm run typecheck` — 0.
- В тесте явно проверить `PRAGMA user_version`, `PRAGMA table_info` и
  `PRAGMA index_list(board_tasks)`.

---

## C5. Доска: `awaiting_spec`, `await-spec`, `spec-ready`

Type: exploratory
Files: `src/v2/board.ts`, `src/v2/cli.ts`, `src/__tests__/v2/board.test.ts`, `src/__tests__/v2/cli-board.test.ts`
Status: [x] done — 2026-12-06 (`awaiting_spec` в `BoardStatus`, `awaitSpec`/`markSpecReady` status-only без модели/файла, блок `awaiting spec` + `spec-ready` в `--board`, заметки, cancel)

### Зачем?

Нужен статус «ждёт спеку», который team естественно игнорирует, и бесплатный
`spec-ready`, который возвращает карточку в `backlog` без модели, сессии,
прогона, файла и approval. Approval/hash — lifecycle мини-стека (phase 2), не
board core.

### Что?

- `BoardStatus += "awaiting_spec"`; `BoardTask`/`list` принимают статус.
- `awaitSpec(taskId, actor, options?: { reason? })`:
  - только из `backlog`; статус меняется, claim/lease не создаются, `attempt` не
    меняется, `execution_ref` не нужен;
  - событие `task/awaiting-spec` в той же транзакции, payload
    `{ previousStatus, reason? }`, без текста SPEC и без пути к нему;
  - повторный `await-spec` на уже `awaiting_spec` — `invalid_transition`;
  - из `running`/`claimed`/`blocked`/`review`/`done`/`cancelled` —
    `invalid_transition` (парковка `running` — phase 2).
- `markSpecReady(taskId, actor)` — **только board-состояние**:
  - только из `awaiting_spec` → `backlog`; иначе `invalid_transition`, а не тихий
    no-op;
  - `attempt` не меняется; `result_summary`/artifacts не трогаются;
    claim/lease/`execution_ref` очищаются, если остались;
  - событие `task/spec-ready` в той же транзакции, payload
    `{ previousStatus }`;
  - **не читает и не пишет `SPEC.md`**, не считает hash, не требует approval, не
    создаёт сессию/расход; одна транзакция БД, без файлового окна.
- `cancel` из `awaiting_spec` работает; `claim/start/submit/accept/rework/retry/
  block` из `awaiting_spec` — `invalid_transition`.
- `--board` (рендер):
  - внутри команды `awaiting_spec`-задачи — отдельным блоком **до** остальных,
    без дублей:
    `bt-… Название (attempt N) @assignee`;
    `approve: deus --board-task spec-ready --board-id bt-…`;
  - без assignee — только строка задачи; путь к SPEC не печатается; `spec:` и
    `spec: missing` не появляются;
  - если в команде только ждущие — печатается только блок, без `(no tasks)`;
  - заметки `task/human-message` — после строки задачи (C3);
  - `--board` остаётся read-only и не создаёт `.deus`.

**Не входит:** team-итог/exit code (C6), help/взаимоисключения (C7),
мини-стек и approval/hash (phase 2).

### Как?

1. Добавить `awaiting_spec` в `BoardStatus`, обновить все `switch`/`if`, где
   перечисляются статусы; `list` принимает новый статус.
2. Реализовать `awaitSpec` (из `backlog`, без владельца lease) и
   `markSpecReady` (status-only); события — в той же транзакции; ошибки через
   `BoardError`.
3. `showBoard`: разбить список на `awaiting` и остальные; напечатать блок и
   команду `spec-ready`; не печатать путь к SPEC; заметки — после строки.
4. Тесты:
   - `await-spec` из `backlog`: статус `awaiting_spec`, событие, claim/lease
     нет, `attempt` тот же;
   - `await-spec` из `running`/`claimed`/`blocked`/`review`/`done`/`cancelled`
     → `invalid_transition`, статус не изменён; повторный `await-spec` — тоже;
   - `spec-ready` из `awaiting_spec` → `backlog`, `attempt` не изменён,
     `execution_ref`/claim/lease очищены, событие `task/spec-ready`; файл не
     читается (spy/отсутствующий файл не мешает); модель/сессия/расход не
     вызываются;
   - `spec-ready` вне `awaiting_spec` → `invalid_transition`;
   - `cancel` из `awaiting_spec`;
   - `--board` печатает блок `awaiting spec`, команду `spec-ready`, не печатает
     `spec:`/`spec: missing`/путь к SPEC; только-ждущая команда — без
     `(no tasks)`; read-only, `.deus` не создан;
   - `--board-message` на `awaiting_spec`: статус остаётся `awaiting_spec`,
     событие ровно `task/human-message`, `task/message` не пишется, `--board`
     печатает заметку `note [actor, createdAt]: …` внутри блока `awaiting spec`
     (Minor 2).

### Зависимости и деградация

- Зависит от C4 (схема v6).
- Деградация: переход вне разрешённых — `invalid_transition`; `spec-ready` без
  файла SPEC — штатный успех (phase 1 не владеет файлом); v5 read-only работает
  без миграции.
- Откат: убрать статус/методы/события и блок в `--board`; вернуть v5 CHECK.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/board.test.ts src/__tests__/v2/cli-board.test.ts` — 0.
- `npm run typecheck` — 0.

---

## C6. Team: `awaiting_spec` не берётся, exit 2

Status: [x] done — 2026-12-06 (`awaitingSpec` в result/summary, exit 2, accounting в `waiting`-ветке, `--team-tasks` warning, `awaiting_spec=<n>`; 118 tests pass, typecheck 0)

Type: exploratory
Files: `src/v2/team.ts`, `src/v2/team-state.ts`, `src/v2/cli.ts`, `src/__tests__/v2/team.test.ts`, `src/__tests__/v2/cli-team.test.ts`

### Зачем?

Team не должен создавать сессию для карточки, которая ждёт человека; итог не
должен говорить `succeeded`, пока есть `awaiting_spec`. Resume не должен трогать
паузу, а `--team-tasks` не должен превращать её в ошибку.

### Что?

- `TeamRunResult.awaitingSpec: number`; итоговая строка печатает
  `awaiting_spec=<n>`.
- `TeamRunSummary` (`team-state.ts`) получает `awaitingSpec`; старые `team.json`
  без поля читаются как 0; битое значение — `invalid_checkpoint`. Записи задач
  (`TeamTaskRecord`) не меняются: в phase 1 team сам не паркует карточку.
- Счётчик считается после прогона через
  `listTeamTasks(board, teamId).filter(status === 'awaiting_spec').length` (без
  `limit`, тот же helper, что ready-путь); в `waiting` (очередь team) он не
  входит.
- `teamExitCode`: `1` — ошибки/потолок (как сейчас); `2` — есть
  `awaitingSpec` при отсутствии ошибок; `0` — нет ни ошибок, ни
  `review`/`blocked`/`waiting`, ни `awaitingSpec`.
- `recordStatus` сохраняет приоритет `interrupted → failed → waiting`;
  `awaitingSpec` учитывается **только** в ветке `waiting` и никогда не
  перекрывает `errors`/`costCapped`/`interrupted`. Итог: `awaiting + error` →
  `failed`, exit 1.
- `selectReadyTasks`/`planTeamTasks` получают задачи через `listTeamTasks`
  (C1, без потолка 1000) и по-прежнему игнорируют всё, кроме
  `backlog`/`claimed`/`review` — закрепить тестом; сессия не создаётся.
- `--resume` не трогает `awaiting_spec`: recovery смотрит только `running`;
  обычный resume продолжает остальные карточки.
- `--team-tasks` с `awaiting_spec`-ID: предупреждение в прогрессе, не ошибка,
  карточка не берётся.
- `closeTeam` отказывает, пока есть ожидающие (существующая проверка
  non-terminal) — тест.

**Не входит:** CLI-блок `--board` (C5), help/флаги (C7), мини-стек (phase 2),
изменение recovery для `running`.

### Как?

1. Расширить `TeamRunResult`/`TeamRunSummary`; обновить `assertTeamSummary` и
   чтение `team.json` (absent = 0, битое — `invalid_checkpoint`).
2. После прогона посчитать `awaitingSpec` через `listTeamTasks(board, teamId)`;
   не добавлять их в `waiting`.
3. Обновить `teamExitCode`, `recordStatus` и финальную строку в `cli.ts`
   (`awaiting_spec=<n>` — stdout, exit code из `teamExitCode`).
4. Тесты:
   - команда только с `awaiting_spec` → сессий 0, `awaitingSpec=1`, итоговая
     строка stdout содержит `awaiting_spec=1`, exit 2, `team.json.status='waiting'`;
   - `awaiting_spec` + готовая карточка → готовая выполняется, пауза не
     считается `waiting`, итог `awaiting_spec=1`;
   - `--resume` не меняет `awaiting_spec`, другие карточки продолжаются;
   - `--team-tasks` явно называет паузу → warning, не error, сессия не создана;
   - >1000 задач: ready-задача и `awaiting_spec` за старым потолком не теряются
     (`listTeamTasks` без `limit`), `awaitingSpec` считается по полной доске;
   - `awaiting_spec` + ошибка/потолок → `team.json.status='failed'`, exit 1,
     `awaitingSpec` не маскирует ошибку;
   - старый `team.json` без `awaitingSpec` читается; `"x"` →
     `invalid_checkpoint`;
   - `closeTeam` отказывает; обычный backlog-путь и старые team-тесты зелёные.

### Зависимости и деградация

- Зависит от C5 (`BoardStatus`/`awaiting_spec`).
- Деградация: старые чекпоинты — 0; битые — fail-closed; recovery `running` не
  меняется.
- Откат: убрать поле/счётчик, вернуть `teamExitCode`/`recordStatus`/итоговую
  строку.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/team.test.ts src/__tests__/v2/cli-team.test.ts` — 0.
- `npm run typecheck` — 0.

---

## C7. CLI phase 1: `await-spec`, `spec-ready`, help

Status: [x] done — 2026-12-06 (`await-spec`/`spec-ready` в `--board-task`, read-only `not_found` без создания `.deus`, help с phase 1-флагами без `--board-flow`; 78 tests pass, typecheck 0)

Type: mechanical
Files: `src/v2/cli.ts`, `src/__tests__/v2/cli-board.test.ts`, `src/__tests__/v2/cli-team.test.ts`

### Зачем?

API доски и team-итог готовы; нужен тонкий CLI-слой, который не добавляет
лишних флагов и не создаёт доску на read-only путях.

### Что?

- `--board-task await-spec` → `board.awaitSpec(id, actor, { reason })`; только
  `backlog`, иначе `invalid_transition`; без token.
- `--board-task spec-ready` → `board.markSpecReady(id, actor)`; без чтения файла
  и без hash; вне `awaiting_spec` — `invalid_transition`.
- Если доски нет, `await-spec`/`spec-ready` не создают `.deus`: read-only
  проверка существования → `not_found: board is not created yet`, exit 1;
  нет задачи — `not_found`, exit 1.
- Help/список действий: `add|…|await-spec|spec-ready`; только phase 1-флаги:
  `--board-graph` (+`--board-status`, `--board-team`, `--json`),
  `--board-message`, `--board-task await-spec`, `--board-task spec-ready`.
- Взаимоисключения: `--board-graph`/`--board-message` уже в C2/C3; `--board-task`
  не комбинируется с ними и с `--team-run`; `--board` — только чтение.
- Отложенных флагов мини-стека в help нет; `--board-task` не получает действий
  мини-стека; help/README (README — C8) не упоминают отложенные флаги как
  рабочие.
- Ошибки — `error: <код>: <текст>`, exit 1, без стектрейса.

**Не входит:** логика переходов/валидации (C5), team-счётчики и печать
`awaiting_spec=<n>` (C6 — в том же `cli.ts`, C7 не дублирует), граф (C2),
заметки (C3), README (C8).

### Как?

1. В `runBoardTask` добавить case `await-spec`/`spec-ready`; ошибки через
   `reportBoardError`.
2. `await-spec`/`spec-ready`: сначала read-only проверка доски и задачи, затем
   writable-вызов; при отсутствии доски/задачи — `not_found` без создания
   `.deus`.
3. Обновить help/список действий; проверить, что отложенных флагов нет.
4. Тесты:
   - `await-spec` из `backlog`; `spec-ready` возвращает в `backlog`, `attempt`
     не изменён;
   - `await-spec` из `running`/`blocked` → exit 1 `invalid_transition`;
   - `spec-ready` вне `awaiting_spec` → exit 1;
   - `await-spec`/`spec-ready` без доски/задачи → `not_found`, exit 1, `.deus`
     не создан;
   - help содержит phase 1-флаги и не содержит отложенных;
   - `--board`/`--board-graph` остаются read-only и не мигрируют v5;
   - реальная v6-доска (после C4–C5) с `done`/`backlog`/`blocked`/
     `awaiting_spec`/просроченным `claimed`: `--board-graph --json` `ready` ===
     `selectReadyTasks(board, teamId)` по ID и порядку, `nodes[].ready`
     совпадает, `awaiting_spec` не ready, порядок стабилен (Minor 5b);
   - `--board-graph --board-status awaiting_spec` после v6: статус виден, фильтр
     оставляет только `awaiting_spec`, `nodes[].ready=false`, ready-флаги других
     узлов не меняются (граф после C4–C5).

### Зависимости и деградация

- Зависит от C2 (граф), C3 (заметки/`--board`), C5 (переходы), C6 (итоговая
  строка `awaiting_spec=<n>` уже напечатана C6 в `cli.ts`; C7 её не дублирует).
- Деградация: нет доски — `not_found`, без создания `.deus`; ошибки доски —
  exit 1 без стектрейса.
- Откат: убрать case/help-строки; API доски остаётся.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/cli-board.test.ts src/__tests__/v2/cli-team.test.ts` — 0.
- `npm run typecheck` — 0.

---

## C8. Документация и инварианты

Type: mechanical
Files: `src/v2/README.md`, `SYSTEM_INVARIANTS.md`
Status: [x] done — 2026-12-06 (README: статусы/таблица переходов, `--board-graph`, `--board-message`, блок `awaiting spec`, v6 + backup `board.db`, два `awaiting_spec`, `team.json.summary.awaitingSpec`/exit 2, границы доверия; C15 в SYSTEM_INVARIANTS.md)

### Зачем?

Поведение и CLI меняются: новый статус, граф, заметки, схема. Доки и инварианты
должны описывать phase 1 без дрейфа и без обещаний phase 2.

### Что?

- `src/v2/README.md`, раздел «Доска задач» и связанные:
  - статусы включают `awaiting_spec`; таблица переходов `await-spec`/
    `spec-ready`/`cancel`;
  - `--board-graph` (text/mermaid/JSON, `--board-status`, `--board-team`,
    `--json`, exit codes, read-only);
  - `--board-message` и `task/human-message`;
  - `await-spec`/`spec-ready`: бесплатно, status-only, `attempt` не меняется,
    файл SPEC не читается;
  - блок `awaiting spec` в `--board`: команда `spec-ready`, без пути к SPEC;
  - v6: только `awaiting_spec` в CHECK, без полей мини-стека; read-only v5;
  - **два разных `awaiting_spec`:** stack-фаза `run.json.phase=awaiting_spec`
    (существующий мини-стек) снимается `--approve-spec`, а board-статус
    `awaiting_spec` — `--board-task spec-ready`; явно сказать, что это разные
    состояния и команды не взаимозаменяемы;
  - **backup перед миграцией:** строка/шаг «перед первой миграцией v5→v6
    скопируйте `board.db`» с примером команды; миграция forward-only;
  - `team.json.summary.awaitingSpec`, exit 2; ready-путь team и граф видят все
    задачи команды (потолок 1000 снят для `selectReadyTasks`/`planTeamTasks`/
    `awaitingSpec`; `waiting`/review/recovery сохраняют `limit: 1_000` и вне
    phase 1, §1.8);
  - «Границы доверия»: доска/gate не защищают от злонамеренного агента;
    `await-spec`/`spec-ready` — UX-гейт, не граница безопасности.
- `SYSTEM_INVARIANTS.md` — новый `C15 «board ideas phase 1»`:
  - ready parity (граф = `selectReadyTasks`), один `listTeamTasks` без
    `limit: 1_000` для ready/planning/`awaitingSpec`; ready-путь team и граф
    видят все задачи; `waiting`/review/recovery сохраняют потолок;
  - human-message не меняет статус и не читает раннерские `task/message`;
  - `awaiting_spec` не берётся team, не входит в `waiting`, даёт exit 2 и
    `team.json.status=waiting` без ошибок;
  - `spec-ready` — status-only: без файла, hash, approval, модели/сессии/расхода;
    `attempt` не меняется;
  - v6 без полей мини-стека; миграция атомарна/идемпотентна; v5 read-only;
  - граф read-only: не создаёт `.deus`, не мигрирует, не пишет события.
- В каждом пункте — ссылка на тест/карточку; не копировать SPEC целиком.

**Не входит:** правка `DESIGN-*`, `deus.json`, `.opencode/**`, V1, SPEC и
отчётов ревью.

### Как?

1. Найти в README разделы «Доска задач», «Команда», «Границы доверия»;
   добавить/обновить без переписывания чужих разделов. В разделе миграции
   добавить backup `board.db` и развести stack-фазу с board-статусом.
2. В `SYSTEM_INVARIANTS.md` добавить C15 и перекрёстные ссылки на C3/C5/C7/C8/
   C11/C14, не меняя старые C-пункты.
3. Сверить команды в README с фактическим `--help`, в том числе что
   `--approve-spec` относится к stack-фазе, а `spec-ready` — к доске.

### Зависимости и деградация

- Зависит от C1–C7 (документируется уже принятое поведение).
- Деградация: если поведение разошлось с текстом — править код/план, не
  подгонять доку под баг.
- Откат: вернуть предыдущие разделы; инварианты не удалять без замены.

### Как проверить?

- `grep -n "board-graph\|human-message\|awaiting_spec\|spec-ready\|approve-spec\|backup\|board.db" src/v2/README.md`.
- `grep -n "C15\|ready parity\|listTeamTasks\|human-message\|awaiting_spec" SYSTEM_INVARIANTS.md`.
- `git diff --check` — 0.

---

## C9. Полная верификация phase 1

Type: mechanical
Files: `.context/code-verification-report-board-phase1.md` (только отчёт)
Status: [x] done — 2026-12-07 (полная верификация phase 1: 825/825 tests, 122 suites, typecheck 0, diff-check 0, read-only smoke; live smoke not required; отчёт `.context/code-verification-report-board-phase1.md`)

### Зачем?

Подтвердить, что план выполнен, а не «должно работать»: команды, exit codes,
покрытые сценарии. Unit/integration — основной гейт; live smoke не требуется,
платные прогоны не запускаются.

### Что?

- `npm run typecheck`.
- Полный `npm test` (тихий прогон, вывод — в файл, смотреть хвост).
- `git diff --check`.
- Ручной read-only smoke на временной БД/репозитории:
  - нет доски → `--board`/`--board-graph` exit 0, `.deus` не создан;
  - v5-фикстура → `--board-graph` без миграции, `user_version` не изменён;
  - цикл/missing/битый JSON → exit 1 без стектрейса;
  - `--json` парсится, `flow`-полей нет; mermaid `flowchart TD`, ID `n0…`, все
    рёбра, экранирование;
  - после v6: `--board-graph --board-status awaiting_spec`; `--board` печатает
    блок `awaiting spec` с `spec-ready` и без пути к SPEC;
  - `block → --board-message → retry` (fake executor) — заметка до `Цель:`;
  - team с `awaiting_spec`: сессий 0, exit 2, `team.json.status=waiting`;
  - `PRAGMA table_info(board_tasks)` без полей мини-стека.
- Отчёт: команды, exit code, числа тестов из вывода, покрытые сценарии,
  разделение unit/integration; если live smoke не запускался — явно `not
  required` и причина, без замены догадкой.
- Не запускать платные прогоны/`--team-run` с живой моделью; не коммитить.

**Не входит:** исправление кода (красная проверка возвращает карточку
исполнителю), платные прогоны.

### Как?

1. Прогнать команды; сохранить вывод/exit code.
2. Пройти критерии SPEC §9 по карточкам C1–C8; каждый пункт — ссылка на
   тест/команду.
3. Записать отчёт; перечислить `[Critical]`/`[Major]`/`[Minor]` честно.
4. Если есть `[Critical]`/`[Major]` — не объявлять готово; вернуть в работу.

### Зависимости и деградация

- Зависит от C8.
- Деградация: красный тест — блокер, не «известный шум»; ручной smoke не
  заменяет unit.
- Откат: отчёт не меняет код; неудачная верификация возвращает карточку.

### Как проверить?

- Все команды выше — exit 0; числа тестов взяты из вывода.
- В отчёте нет `[Critical]`/`[Major]`; `[Minor]` перечислены.
- `git status --short` не содержит незапланированных изменений.

---

## 3. Покрытие критериев SPEC §9

| Критерий phase 1 | Где закрывается |
|---|---|
| Ready-множество и порядок графа = `selectReadyTasks` | C1 parity; C2 JSON `ready` |
| `dependsOnValid` обязателен; фикстуры `BoardTask` в `lead.test.ts` обновлены, typecheck зелёный | C1 `lead.test.ts` |
| Ready parity на 1001 задаче: `listTeamTasks` без `limit: 1_000`; граф = `selectReadyTasks` по ID и порядку | C1 parity; C2 JSON `ready`; C6 team-тест |
| Ready-путь team и граф видят все задачи команды; потолок 1000 снят для `selectReadyTasks`/`planTeamTasks`/`awaitingSpec`; `waiting`/review/recovery — вне phase 1 | C1/C6; §1.8 |
| `awaiting_spec` не ready; живой `claimed` не ready; просроченный lease ready | C1 unit; C7 после v6 |
| v6 parity на реальной доске с `awaiting_spec` | C7 |
| Цикл/self-loop → exit 1 без стектрейса | C1 cycles; C2 CLI/exit |
| Mermaid: `flowchart TD`, ID `n0…`, все рёбра, экранирование | C2 mermaid-тест |
| `--json` парсится; `teams/nodes/edges/layers/ready/waiting/cycles/diagnostics`; без полей мини-стека | C2 |
| `--board-status` фильтрует, ready-флаги узлов не меняются | C2 |
| `block → message → retry`: заметка до `Цель:`, раннерский `task/message` не попал | C3 integration |
| v5→v6 идемпотентна; v4→v6; read-only v5; нет полей мини-стека | C4 |
| v4→v6: `model` добавляется `ensureBoardTaskColumns` до rebuild; тест `model IS NULL` | C4 |
| `await-spec` из `backlog`; `spec-ready` в `backlog`, `attempt` не меняется; запрещённые переходы | C5 |
| `spec-ready` без файла SPEC, без модели/сессии/расхода | C5 |
| `--board-message` на `awaiting_spec`: статус не меняется, `task/human-message`, заметка в блоке | C5 |
| `--board` — отдельный блок `awaiting spec`, без пути к SPEC; read-only | C5 |
| `awaiting_spec` не берётся team, не `waiting`, exit 2, stdout `awaiting_spec=<n>`, `team.json=waiting` | C6 (`team.test.ts`, `cli-team.test.ts`) |
| `awaiting_spec` + ошибка → `failed`, exit 1 | C6 |
| `--resume` не трогает паузу; `closeTeam` отказывает | C6 |
| Help/CLI: только phase 1-флаги; отложенных нет | C7 |
| README и C15 | C8 |
| README: два `awaiting_spec` разведены (stack `run.json.phase` vs board), backup `board.db` | C8 |
| `npm run typecheck`, полный `npm test`, `git diff --check` | C9 |

## Deferred: phase 2 — карточка-мини-стек

Раздел фиксирует отложенное, чтобы phase 1 не потеряла контекст. **Ни один
пункт здесь не является активной карточкой, требованием или критерием приёмки
phase 1** и не входит в карту зависимостей.

**Что отложено:**

- `flow=stack|stack_strict` и `--board-flow`; карточка-мини-стек
  `discover → approval → planning → plan_review → implementing` внутри
  `.deus/runs/<runId>/<taskId>/`.
- `src/v2/card-stack.ts`, `src/v2/card-checkpoint.ts`, `card.json`.
- Auto-approval при пустых вопросах; `spec-ready` с approval hash/checkpoint;
  `confirmSpecStatus`/SHA-256 в карточном пути; матрица `phase`/approval.
- `stack_run` на доске (durable-указатель и владелец checkpoint), первый
  `card.json` до платной сессии, cross-run resume, восстановление после падения
  между `card.json` и статусом.
- Стоимость вложенных сессий: `onUsage`, `agentUsage` по ролям,
  reconciliation `card.json`/`team.json`, per-agent budget, ledger
  `card.json.stackUsage`, fail-closed unknown.
- Q1 (opt-in), Q3 (когда пауза после `discover`), Q4 (объём v1), Q5 (модели
  ролей и `assignee`/`model` только implementer).
- C8 baseline team run и его evidence.
- Внутренние карточки, внутренний gate, внешний merge/accept мини-стека,
  изоляция провала stack-карточки.
- Схема phase 2: v7-rebuild или additive-миграция под свои поля; в v6 они не
  резервируются.

**Почему отложено.** Три прохода ревью показали, что мини-стек тянет отдельный
lifecycle с собственными durability/стоимость/resume-инвариантами: когда
выставлять `stack_run`, что делать при падении до checkpoint, как продолжать
новый прогон, как не потерять/удвоить стоимость, как проверять hash SPEC перед
implementing/merge. Ни один из этих пунктов не нужен графу, заметке и ручной
паузе; смешение уже давало Critical по `stack_run`, потерю checkpoint и
двойной/потерянный счёт стоимости. См. SPEC §6.

**Где смотреть при возврате:**

- `SPEC.md` §0, §6, §8.2, §11 (deferred-решения);
- `DESIGN-BOARD-IDEAS.md` §5.3 (шаг 3, мини-стек);
- `DESIGN-LONG-HORIZON.md` §10 (кирпичи 2/3/6);
- `.context/plan-review-report.md`, `.context/plan-review-report-2.md`,
  `.context/plan-review-report-3.md` — полный список Critical/Major/Minor;
- текущая история `PLAN.md` (планировщик переписал его под phase 1) и
  `tasks/2026-12-03-reliability/SPEC.md` (формат resume).

## 4. Спорные места для ревьюера

1. **`ReadyCandidate.status: string` (C1).** Ready — allowlist
   (`backlog`/просроченный `claimed`), поэтому новый статус не ready без правки
   предиката; это позволяет протестировать `awaiting_spec` до появления статуса
   в `BoardStatus`. Ревьюеру — подтвердить, что это не ослабляет типизацию
   `BoardTask` и не создаёт второй источник истины о статусах.
2. **C1/C5 split.** Unit на ready-предикат с `awaiting_spec` — в C1; полный
   graph/CLI-тест с реальными строками — после v6 (C5/C7). Ревьюеру —
   подтвердить, что критерий SPEC «awaiting_spec не ready» закрыт, а не отложен.
3. **`TaskRunResult` не расширяется (C6).** В phase 1 team сам не паркует
   карточку: статус меняет человек, `awaitingSpec` считается по доске. Старое
   расширение `TaskRunResult.status += awaiting_spec` относилось к мини-стеку и
   убрано. Ревьюеру — подтвердить, что phase 1 не теряет нужный тип.
4. **`await-spec`/`spec-ready` без доски (C7).** План требует read-only
   проверку и `not_found` без создания `.deus` (SPEC явно требует это для
   `--board-message`, для `--board-task` молчит). Парковать нечего, создавать
   пустую доску — побочный эффект. Ревьюеру — подтвердить, что это не
   расходится с SPEC.
5. **`--board`-блок `awaiting spec` — в C5, не в C7.** Одна функция
   `showBoard`; C5 владеет контрактом статуса и рендером блока, C7 — только
   help/взаимоисключения/`not_found`. Ревьюеру — подтвердить, что требование
   SPEC не потеряно между карточками.
6. **`--board-status awaiting_spec` до v6 (C2).** Значение принимается в
   allowlist сразу (фильтр — проекция), реальные строки появляются после C4–C5;
   тест фильтра — в C7. Ревьюеру — подтвердить, что раннее принятие значения не
   маскирует отсутствие статуса в схеме.
7. **v6 без полей мини-стека (C4).** `PRAGMA table_info` — явный тест. Phase 2
   примет своё решение о схеме. Ревьюеру — подтвердить, что в активной части
   нет «зарезервированных» полей.
8. **Порядок C1→C9.** C3 технически независим, но выполняется после C2 по
   SPEC §4; параллельный запуск не планируется. Ревьюеру — подтвердить, что
   карта зависимостей не требует C3 раньше C2.
9. **Снятие потолка 1000 (C1/C2/C6).** `limit: 1_000` снят осознанно только
   для ready-пути (`selectReadyTasks`/`planTeamTasks`/`awaitingSpec`) и графа;
   `waiting`/review/recovery-выборки team сохраняют потолок и вне phase 1.
   Ревьюеру — подтвердить, что это не создаёт неожиданной нагрузки/регрессии и
   что parity-тест на 1001 задаче доказывает поведение.
