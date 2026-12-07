# SPEC: Доска идей — граф, заметка человеку и пауза «ждёт спеку» (phase 1)

> Task: 2026-12-06-board-ideas
> Status: confirmed
> Scope: phase 1 — board core
> Confirmed: 2026-12-06
> Deferred: mini-stack (phase 2)
> Дата: 2026-12-06
> Проект: deus V2 runner (`src/v2`), HEAD `60c3c8f`
> Связанные документы: `DESIGN-BOARD-IDEAS.md` §5.1–5.2, §6;
> `DESIGN-LONG-HORIZON.md` §8 (DAG), §10 (кирпичи 2/3/6);
> `DESIGN-CONDUCTOR-MODE.md` §8 (риск дублирования);
> `src/v2/README.md` (канон CLI и границы доверия);
> `SYSTEM_INVARIANTS.md` C3, C5, C7, C8, C11, C14;
> `PLAN.md` C1–C7 (phase 1) и C8–C12b (deferred);
> `.context/plan-review-report.md`, `.context/plan-review-report-2.md`,
> `.context/plan-review-report-3.md`;
> `tasks/2026-12-03-reliability/SPEC.md` (формат и решения по resume).

## 0. Решение о scope 2026-12-06

Пользователь подтвердил сужение задачи **2026-12-06**: сначала делаем board
core, мини-стек — отдельной задачей phase 2. Это не новый черновик: `Status:
confirmed` сохраняется, меняется только объём подтверждённой задачи.

**Почему режем.** Три прохода `plan-reviewer` показали, что мини-стек тянет за
собой отдельный lifecycle, а не board-поведение:

- `stack_run`/первый `card.json`/cross-run resume: когда выставлять указатель,
  что делать при падении до checkpoint, как продолжать новый `--team-run`
  (report 1, Critical; report 2, Critical/N1; report 3, Major 1–2);
- hash SPEC перед implementing/merge (report 1, Major 1);
- стоимость вложенных сессий, `onUsage`, reconciliation `card.json`/`team.json`
  и Q5 (report 1, Major 2; report 2, Major 4; report 3, Minor 1).

Ни один из этих пунктов не нужен графу, заметке и ручной паузе «ждёт спеку».
Смешивать их в одном SPEC и одном плане — значит снова получить непроверяемый
дифф.

**Входит в phase 1 (активные требования):**

1. `--board-graph`: read-only граф, общий ready-предикат с `selectReadyTasks`,
   слои, mermaid, `waiting`, диагностика циклов и битых зависимостей, `--json`,
   фильтр по статусу, exit codes.
2. `--board-message`: отдельное событие `task/human-message`, `promptFor`,
   `--board`, сценарий `block → message → retry`.
3. `awaiting_spec`: durable-пауза на доске, карточка не берётся `--team-run`,
   `--board` показывает отдельной группой, `spec-ready` возвращает в `backlog`;
   `teamExitCode`/`team.json` учитывают паузу.
4. Схема `board.db` v6: миграция v5→v6 только ради статуса `awaiting_spec`;
   идемпотентность; read-only v5.
5. CLI: `--board-graph`, `--board-message`, `--board-task await-spec`,
   `--board-task spec-ready`, блок `awaiting spec` в `--board`.
6. Документация и инварианты phase 1: README и C15.

**Отложено в phase 2 (не активные требования):**

`flow=stack|stack_strict`, карточка-мини-стек, `card-stack.ts`, `card.json`,
auto-approval, approval hash/checkpoint, `stack_run`, cost reconciliation,
`onUsage`, Q1/Q3/Q4/Q5, C8 baseline team run, cross-run resume мини-стека,
внутренние карточки и внешний merge/accept мини-стека. Подробности — §6.

**Решение по схеме.** В v6 добавляется **только** `awaiting_spec` в
`CHECK(board_tasks.status)`. Колонки `flow` и `stack_run` в phase 1 **не
добавляются**. Причины:

- в phase 1 нет ни одного writer'а `card.json`/`stack_run`; поля были бы
  мёртвыми и подразумевали поведение, которого нет;
- `flow` потребовал бы значения по умолчанию, CLI-флаг и ветвление team — то
  есть мини-стек протёк бы в board core;
- `stack_run` без checkpoint не имеет смысла и создаёт ложный durable-указатель;
- phase 2 примет собственное решение: v7 или additive-миграция под свои поля.
  Резервировать их в v6 «на будущее» запрещено: мёртвое поле хуже отсутствующего.

`--board-flow` в phase 1 не добавляется. Если мини-стек вернётся, его CLI будет
спроектирован вместе с phase 2, а не унаследован из отложенного SPEC.

**Решение по пути к SPEC.** В phase 1 доска **не хранит и не печатает путь к
`SPEC.md`**. Спека — внешний артефакт человека (ручная правка, корневой
`SPEC.md`, отдельный stack-прогон); у доски нет поля, где этот путь был бы
источником истины. `--board` для `awaiting_spec` печатает строку задачи и
команду `spec-ready`, без `spec:`/`checkpoint`.

**Ссылки на отчёты:** `.context/plan-review-report.md` (1 Critical, 6 Major,
8 Minor), `.context/plan-review-report-2.md` (1 Critical, 3 Major, 2 Minor),
`.context/plan-review-report-3.md` (2 Major, 1 Minor). Их выводы — вход в это
решение; они не переписываются и не удаляются.

## 1. Проблема

Идеи приходят пачкой, в разное время и разного веса. Сегодня деус умеет либо
одну линейную stack-цепочку в корне проекта, либо плоскую доску, где карточка —
это одна сессия одного агента. Для board core больно следующее:

1. **Идея не умеет «ждать спеку».** В `board_tasks.status` нет состояния, в
   котором карточка лежит и ждёт решения человека, а `--team-run` её не берёт
   (`ПОДТВЕРЖДЕНО`: `src/v2/board.ts:14-21`, `src/v2/store.ts:39-41`).
2. **Граф зависимостей не виден.** `depends_on` уже исполняется
   (`selectReadyTasks`, `team.ts:403-439`), но `--board` печатает плоский
   список (`cli.ts:1152-1166`); нет слоёв, mermaid и диагностики циклов.
3. **Человеческое указание после `block` теряется.** `retry` чистит
   `blocked_reason`/`result_summary` (`board.ts:757-781`), а `promptFor` читает
   только `task/reworked` (`team.ts:316-333`, `team.ts:356-397`). Агент
   следующей попытки не видит, что именно человек хотел поправить.
4. **`--board` не показывает заметки и ожидание спеки.** Человек не видит, где
   остановилась идея и что нужно сделать, кроме чтения событий вручную.

Phase 1 закрывает эти четыре боли. Она **не автоматизирует** `discover`:
человек сам решает, как написать спеку — вручную, в корневом `SPEC.md` или
внешним stack-прогоном. Это осознанная граница, а не недоделка. Мини-стек,
который сам пишет спеку и встаёт на вопросы, — phase 2.

Если не делать phase 1: каждая новая идея снова либо запускается без спеки,
либо маскируется под `blocked`, граф зависимостей приходится держать в голове,
а замечания после блокировки теряются между попытками.

## 2. Сценарии

### S1. «Идея ждёт спеку вручную»

1. Человек добавляет карточку обычным `--board-task add` (без `flow`; phase 1
   не меняет модель «одна карточка — одна сессия»).
2. Пока спеки нет, человек выполняет
   `deus --board-task await-spec --board-id bt-…`. Карточка переходит в
   `awaiting_spec`, durable на доске.
3. `--team-run` её не берёт; `--board` показывает её отдельным блоком
   `awaiting spec`; процесс может умереть и перезапуститься — статус остаётся.
4. Человек пишет спеку удобным способом: вручную, в корневом `SPEC.md`, или
   внешним stack-прогоном. Доска не читает и не проверяет файл.
5. Человек выполняет `deus --board-task spec-ready --board-id bt-…`.
   Команда не зовёт модель, не создаёт сессию, не запускает прогон и не тратит
   деньги: она только возвращает карточку в `backlog` и пишет событие.
6. Следующий `--team-run` берёт карточку как обычную backlog-задачу. Phase 1 не
   проверяет наличие SPEC, не считает hash и не хранит approval — это
   ответственность человека и phase 2.

### S2. «Одна карточка проходит до кода» (существующий путь, не меняется)

1. Карточка в `backlog` с готовыми зависимостями.
2. `--team-run` делает claim, worktree, одну executor-сессию, gate, commit,
   serialized merge, post-merge gate и `accept` — как сегодня.
3. Phase 1 не добавляет внутренние карточки, `discover`, `planning` или
   `card.json`. Этот сценарий — регрессионная граница: board core не должен
   сломать текущий team-путь.

### S3. «Заметка после block»

1. Карточка в `blocked`; причина — упавший gate или слова агента.
2. Человек: `--board-message "не удаляй тест, почини причину"`.
3. `--board-task retry`; следующий `--team-run` собирает промпт, где заметка
   стоит выше цели.
4. `--board` показывает заметку на карточке; после рестарта она на месте.

### S4. «Граф доски»

1. На доске есть `done`, `backlog`, `blocked`, `awaiting_spec`, просроченный
   `claimed` и зависимости между ними.
2. `--board-graph` печатает слои, ready-узлы, очередь `waiting`, mermaid и
   диагностику; `--board-graph --json` даёт тот же граф машине.
3. Набор ready-узлов совпадает с тем, что возьмёт `selectReadyTasks`.
4. Доска с циклом даёт понятное сообщение и exit 1, без стектрейса.

### S5. «Пауза и провал одной карточки не валят соседние»

1. Две карточки в одной команде: одна в `awaiting_spec`, вторая в `backlog`.
2. `--team-run` берёт только вторую; первая не создаёт сессию и не считается
   `waiting`-работой.
3. Если вторая падает на gate, первая остаётся ждать спеку; итог — `blocked` +
   `awaiting_spec`, exit 2. Провал одной карточки не отменяет паузу другой.

### S6. Пустая доска / первый запуск

- Нет `.deus/board.db`: `--board`, `--board-graph` печатают «board: not created
  yet», exit 0, ничего не создают. `--board-message` без доски — `not_found`,
  exit 1, доска не создаётся.
- Доска есть, но задач нет: граф печатает `(no tasks)`, JSON — пустые массивы.
- `--board-task await-spec`/`spec-ready` без задачи — `not_found`, exit 1.

### S7. Ошибки и деградация

- Цикл или отсутствующая зависимость — диагностика и exit 1; карточка не ready.
- `depends_on_json` не парсится — диагностика, не молчаливый `[]`.
- Процесс умер в `awaiting_spec` — карточка остаётся ждать, resume её не трогает.
- `spec-ready` без файла SPEC — штатный переход в `backlog`: phase 1 не владеет
  файлом и не проверяет его. Это не ошибка, а явная граница.
- `await-spec` из `running`, `claimed`, `blocked`, `review`, `done`, `cancelled`
  — `invalid_transition`; phase 1 парковка только из `backlog`.
- `spec-ready` не из `awaiting_spec` — `invalid_transition`.
- Процесс умер во время исполнения — штатное восстановление team (`running` →
  `blocked`), `retry` продолжает по существующим правилам; phase 1 его не
  меняет.

## 3. Текущее поведение (факты)

Все ссылки — на HEAD `60c3c8f`; после правок искать по символам.

| Факт | Где | Статус |
|---|---|---|
| Статусы доски: `backlog, claimed, running, review, done, blocked, cancelled`; CHECK в схеме | `board.ts:14-21`, `store.ts:39-41` | ПОДТВЕРЖДЕНО |
| `depends_on` проверяется при `add` (существование и та же команда) и при `claim` (`dependency_not_done`) | `board.ts:443-454`, `board.ts:508-516` | ПОДТВЕРЖДЕНО |
| Ready = `backlog` с `done`-зависимостями или `claimed` с истёкшим lease; сортировка priority desc, createdAt asc | `team.ts:403-439` | ПОДТВЕРЖДЕНО |
| `--board` открывает базу только на чтение и печатает плоский список | `cli.ts:1139-1182`; `README` «Доска задач» | ПОДТВЕРЖДЕНО |
| `promptFor` собирает заметки только из `task/reworked`, иначе берёт `resultSummary` | `team.ts:316-333`, `team.ts:356-397`, `team.ts:746-750` | ПОДТВЕРЖДЕНО |
| `retry` чистит `blocked_reason`, `result_summary`, `verification`, `execution_ref`; `block` чистит artifacts | `board.ts:714-781` | ПОДТВЕРЖДЕНО |
| `addMessage` пишет `task/message` и не меняет статус; CLI-входа нет | `board.ts:810-819`; `cli.ts:176-186` | ПОДТВЕРЖДЕНО |
| Раннер сам пишет `task/message` (`gate failed: …`, `branch … was not merged`) | `team.ts:839`, `team.ts:995-999` | ПОДТВЕРЖДЕНО |
| `teamExitCode`: 1 — ошибки/потолок, 2 — review/blocked/waiting/interrupted/rework, 0 — всё влито | `team.ts:146-156` | ПОДТВЕРЖДЕНО |
| `waiting` считает `backlog`/`claimed`, которые не попали в результаты | `team.ts:1683-1688` | ПОДТВЕРЖДЕНО |
| `closeTeam` отказывает, пока есть не-терминальные задачи | `board.ts:374-385` | ПОДТВЕРЖДЕНО |
| Recovery переводит в `blocked` только `running` с раннерным `execution_ref` | `team.ts:1024-1094` | ПОДТВЕРЖДЕНО |
| `recordStatus`: `interrupted` → `failed` → `waiting`; счётчики `review/blocked/waiting` | `team.ts:1125-1134` | ПОДТВЕРЖДЕНО |
| `team.json` — run-record; `summary` обязателен, старые поля optional | `team-state.ts:31-61`, `team-state.ts:111-150` | ПОДТВЕРЖДЕНО |
| Схема `board.db` — v5; миграция идемпотентна через `user_version` | `store.ts:13`, `store.ts:225-255` | ПОДТВЕРЖДЕНО |
| `--board-graph`, `--board-message`, `awaiting_spec` в доске отсутствуют | grep по `src/v2` | ПОДТВЕРЖДЕНО |
| V1 (`src/dag/`) заморожен и не используется V2 | `INDEX.md`, `DESIGN-BOARD-IDEAS.md` §5 | ПОДТВЕРЖДЕНО |
| Доска и gate — не граница безопасности: агенты и задачи доверенные | `README` «Границы доверия», `SYSTEM_INVARIANTS.md` | ПОДТВЕРЖДЕНО |

### 3.1. Чего нет в phase 1

- Нет отдельного вида графа и `--json` для него.
- Нет человеческого события, отдельного от раннерского `task/message`.
- Нет статуса доски «ждёт спеку»; `awaiting_spec` живёт только внутри stack
  (`run.json.phase`), а не на доске.
- Нет `card.json`, `card-stack.ts`, `stack_run`, `flow` и автоматического
  `discover` внутри карточки. Это **отложено** в phase 2, а не «забыто».
- Нет чтения/записи SPEC/PLAN карточки на доске: phase 1 не владеет этими
  файлами.

## 4. Целевое поведение

Три блока, которые должны стать правдой в phase 1:

1. **`--board-graph`** — read-only представление того же графа, который исполняет
   `selectReadyTasks`: текст со слоями, mermaid, `waiting`, диагностика циклов и
   битых зависимостей, `--json` и фильтр по статусу.
2. **`--board-message`** — человеческая заметка на карточке отдельным событием
   `task/human-message`; читается промптом следующей попытки, переживает рестарт,
   видна в `--board`.
3. **`awaiting_spec`** — отдельный статус доски: карточка ждёт спеку, team её не
   берёт, `--board` показывает отдельной группой, `spec-ready` возвращает в
   `backlog`, `teamExitCode`/`team.json` учитывают паузу; миграция v5→v6
   работает.

Порядок реализации и зависимость: граф → заметка → `awaiting_spec`.
Граф и заметка не требуют схемы; `awaiting_spec` — первая и единственная
миграция phase 1. Мини-стек в этот порядок не входит.

## 5. Требования phase 1

### 5.1. `--board-graph`

**CLI.**

```text
deus --board-graph [--board-team <name>] [--board-status <csv>] [--json] [--cwd <project>]
```

- `--board-graph` — режим только чтения. Не комбинируется с `--board`,
  `--board-task`, `--board-message`, `--team-run`, `--wake*`, `--swarm`.
  `--json` разрешён с `--board-graph`; вывод в stdout — только JSON, сообщения —
  в stderr.
- `--board-status` — фильтр по статусам, значения через запятую:
  `backlog,claimed,running,review,done,blocked,cancelled,awaiting_spec`.
  Неизвестное значение — `error: invalid_input: …`, exit 1.
- `--board-team <name>` — необязательный фильтр по имени команды (имя уже
  используется в `--board-team` при `add`). Неизвестная команда — `not_found`,
  exit 1. Без флага — все команды.

**Источник данных.** Только `Board.list()` / `Board.list({ teamId })`;
`depends_on` уже разобран в `BoardTask.dependsOn` (`board.ts:272`). Граф не читает
`board.db` в обход доски. Для битого `depends_on_json` нужен диагностический путь
(поле валидности в `BoardTask` или read-only метод доски, возвращающий сырое
значение): сейчас `parseJson` молча подставляет `[]` (`board.ts:234-240`,
`board.ts:272`), и граф не должен тихо считать битую зависимость отсутствующей.

**Ready — тот же предикат, что у `selectReadyTasks`.**

- Все `dependsOn` имеют статус `done`; отсутствующая зависимость не считается
  `done`.
- `status === "backlog"` — ready; `status === "claimed"` — ready только если
  `leaseUntil <= now`; остальные статусы не ready.
- Сортировка: `priority` desc, `createdAt` asc.
- `team.ready` в JSON — ровно ID из `selectReadyTasks(board, teamId)` в том же
  порядке. Это главный критерий; дублировать предикат нельзя — общий чистый
  helper, используемый и `selectReadyTasks`, и графом. Где он живёт
  (`team.ts` или отдельный маленький модуль) — решает план; контракт один.
- Битый `dependsOn` не ready; для этого `BoardTask` несёт валидность разбора,
  а не только `[]`. `selectReadyTasks` использует тот же helper и на битом
  `dependsOn` задачу не берёт (fail-closed), иначе parity-тест на повреждённой
  доске был бы ложным.

**Слои.**

- `layer = 0` для узлов без существующих зависимостей.
- Иначе `layer = 1 + max(layer(dep))` по существующим зависимостям.
- Узел с отсутствующей зависимостью, битым JSON или циклом получает
  `layer = null`, `unresolved = true`; его потомки тоже `unresolved`.
- `layers` содержит только слои с конечным номером; unresolved-узлы — отдельно.

**Циклы.**

- Найти сильно связные компоненты (SCC) или эквивалент; каждый цикл — список ID
  в порядке обхода; self-loop — один ID.
- В тексте: `cycle: bt-a -> bt-b -> bt-a`; в JSON: `cycles: string[][]` и
  диагностика `{ code: "cycle", teamId, taskIds }`.
- Exit 1. Никакого стектрейса: ошибка оформляется как `error: <code>: <text>`
  или диагностика в JSON.
- Цикл не должен вешать построение остального графа: остальные узлы и слои
  печатаются.

**Отсутствующие и битые зависимости.**

- `missingDependencies` — ID, которых нет на доске (или они из другой команды);
  узел не ready, `unresolved = true`; диагностика `missing_dependency`; exit 1.
- `invalid_dependency_json` — `depends_on_json` не парсится или не массив;
  узел не ready, `unresolved = true`; exit 1.
- Причина: `createTask` не даёт создать такую зависимость (`board.ts:443-454`),
  `prune` не удаляет задачи, от которых зависят живые (`board.ts:889-896`).
  Значит, это порча БД или ручная правка; молчать нельзя.

**Текст.** Стабильный человекочитаемый формат, по команде:

````text
team main (team-…) — active
ready (2): bt-…, bt-…
layer 0:
  bt-… [backlog] Первая идея
  bt-… [awaiting_spec] Четвёртая идея — ждёт спеку
layer 1:
  bt-… [blocked] Вторая идея — deps: bt-… [done]
waiting (1):
  bt-… [backlog] Третья идея — ждёт bt-… [blocked]
unresolved (1):
  bt-… [backlog] Битая — missing: bt-…
mermaid:
```mermaid
flowchart TD
  n0["bt-… Первая идея (backlog)"]
  n1["bt-… Вторая идея (blocked)"]
  n0 --> n1
```
````

- `waiting` — `backlog` с существующими, но не `done` зависимостями. Это не
  `waiting` из итога team (`team.ts:1683-1688`); в тексте подписать
  «ждёт зависимости», чтобы не путать.
- `awaiting_spec` показывается статусом; в ready не попадает.
- Пустая команда — `(no tasks)`.

**Mermaid.**

- `flowchart TD`; ID узлов `n0`, `n1`, … (не сырые `bt-…`, чтобы не ломать
  парсер); метка — `bt-… title (status)` с экранированием кавычек.
- Ребро `dep --> task` (от зависимости к зависимой).
- Один блок на команду; при нескольких командах — несколько блоков или
  subgraph, но без смешивания узлов.

**JSON.** Схема должна быть пригодна агенту/скрипту, не только человеку:

```json
{
  "version": 1,
  "generatedAt": "2026-12-06T12:00:00.000Z",
  "boardCreated": true,
  "teams": [
    {
      "teamId": "team-…",
      "name": "main",
      "status": "active",
      "nodes": [
        {
          "id": "bt-…",
          "title": "…",
          "status": "backlog",
          "priority": 0,
          "attempt": 1,
          "assignee": null,
          "model": null,
          "dependsOn": ["bt-…"],
          "dependencies": [
            { "id": "bt-…", "status": "done", "present": true }
          ],
          "layer": 1,
          "ready": false,
          "waiting": true,
          "unresolved": false,
          "missingDependencies": []
        }
      ],
      "edges": [{ "from": "bt-…", "to": "bt-…" }],
      "layers": [["bt-…"], ["bt-…"]],
      "ready": ["bt-…"],
      "waiting": ["bt-…"],
      "unresolved": ["bt-…"],
      "cycles": [],
      "missingDependencies": [{ "taskId": "bt-…", "missing": ["bt-…"] }]
    }
  ],
  "diagnostics": [
    { "code": "cycle", "teamId": "team-…", "taskIds": ["bt-…", "bt-…"] }
  ]
}
```

- `boardCreated: false`, `teams: []`, `diagnostics: []` — если доски нет;
  exit 0.
- `dependencies` содержит и present, и status, чтобы скрипт не ходил в другие
  поля. `dependsOn` сохраняет исходный порядок; `edges` — только существующие
  рёбра.
- `ready` — массив ID в порядке `selectReadyTasks`; `nodes[].ready` — истина для
  каждого узла независимо от фильтра.
- `--json` не печатает mermaid и текст; только объект. Поля `flow` нет: phase 1
  не добавляет `flow`.

**Фильтр по статусу.**

- Фильтр — проекция уже построенного графа: ready/layers/cycle считаются по
  полной доске, затем узлы без подходящего статуса убираются.
- Рёбра, у которых скрыт хотя бы один конец, в `edges`/mermaid не попадают;
  `dependsOn`/`dependencies` узла сохраняют скрытые ID.
- `team.ready` в отфильтрованном JSON содержит только видимые ready-узлы;
  `nodes[].ready` не меняется. В тексте скрытая зависимость помечается
  `<id> (hidden)`.
- Пустой результат фильтра — `(no tasks match status …)`, JSON с пустыми
  массивами, exit 0.
- Критерий «граф = `selectReadyTasks`» проверяется на графе без фильтра.

**Поведение и коды.**

| Ситуация | Вывод | Exit |
|---|---|---|
| Валидный граф, есть waiting, unresolved нет | текст/JSON | 0 |
| Пустая доска / нет БД | `board: not created yet` или `(no tasks)` | 0 |
| Нет совпадений по фильтру | пустой результат | 0 |
| Цикл | диагностика + сообщение | 1 |
| Отсутствующая зависимость | диагностика | 1 |
| Битый `depends_on_json` | диагностика | 1 |
| Неизвестная команда/статус | `error: not_found`/`invalid_input` | 1 |

- `--board-graph` не создаёт `.deus`, не мигрирует БД и не пишет события. На
  v5-доске (без `awaiting_spec` в CHECK) и на v6 работает read-only.

### 5.2. `--board-message`

**CLI.**

```text
deus --board-message "<text>" --board-id bt-… [--board-actor me] [--cwd <project>]
```

- Отдельный флаг, не вариант `--board-task`: у действия другая семантика
  (журнал, не переход). Взаимоисключающий с `--board`, `--board-task`,
  `--board-graph`, `--team-run`, `--wake*`, `--swarm`.
- `--board-id` обязателен; пустой текст — `error: invalid_input`, exit 1.
- Нет `.deus/board.db` — `error: not_found: board is not created yet`, exit 1,
  доска не создаётся. Нет задачи — `not_found`, exit 1. Проверка существования
  идёт через read-only открытие до writable-открытия, иначе `openBoard` создаст
  `.deus` и `main`.
- Разрешён в любом статусе, включая `done`, `cancelled`, `awaiting_spec`;
  статус не меняется, claim/lease/token не нужны.

**Событие.**

- Новый тип `task/human-message`, payload `{ text }`; актор — `--board-actor`
  (по умолчанию `main`). Существующий `task/message` остаётся за раннером.
- `Board.addMessage` сохраняет текущее поведение (`task/message`), чтобы
  `team.ts:839`, `team.ts:995-999` и `sessions.ts:804` не меняли смысл.
  Для человека — отдельный метод (например, `addHumanMessage`) или опция типа;
  выбор API — за планом, контракт — тип события.
- Валидация: непустой текст; полный текст хранится в БД. В промпт попадает не
  больше 3 последних сообщений, каждое обрезается до 500 символов; обрезка —
  только в промпте, не в событии.
- Событие не будит сессию, не пишет в outbox и не участвует в бюджете/стоимости.
  Это явный non-goal: отправка в живую сессию (`messageTask`) и обход
  outbox/`budget` не входят.

**`promptFor`.**

- Собирает заметки из `task/reworked` (как сейчас) **и** `task/human-message`.
  `task/message` от раннера не читается: иначе в промпт попадёт `gate failed: …`
  или `branch … was not merged`.
- Блок заметок стоит **выше** `Цель:`; человеческие сообщения — после
  rework-заметок, все вместе в одном блоке «предыдущая попытка / указания
  человека».
- `resultSummary` подставляется, только если нет ни rework-заметок, ни
  человеческих сообщений (сохраняем текущее поведение `team.ts:746-750`).
- Для обычной карточки phase 1 это единственный промпт, куда попадают заметки.

**`--board`.**

- Для каждой задачи печатает до 3 последних `task/human-message` одной строкой:
  `note [actor, createdAt]: text` (сокращение с `…` для длинного текста).
- Показывает заметки и у терминальных задач; только чтение.
- Существующий вывод статусов/событий не ломается; при отсутствии заметок
  дополнительных строк нет.

**Сценарий приёмки.** `block` → `--board-message` → `retry` → следующий
`--team-run` (fake executor) получает промпт, содержащий заметку до `Цель:`;
`--board` показывает её; событие `task/human-message` есть в БД, `task/message`
от раннера в промпт не попал.

### 5.3. `awaiting_spec` (ручная пауза)

**Решение: отдельный статус доски, не поле `stage` при `blocked`.**

| Вариант | Плюсы | Минусы |
|---|---|---|
| **Отдельный статус `awaiting_spec`** (выбран) | Виден в `list`, `--board`, фильтрах и CHECK; `selectReadyTasks` естественно игнорирует; `closeTeam` считает незавершённым; нет двух осей состояния | Нужен rebuild таблицы из-за CHECK; новый статус во всех switch |
| Поле `stage` при `blocked` | `ALTER TABLE ADD COLUMN` проще, нет rebuild | `blocked` врёт о причине; `retry`/`block` должны сохранять stage; фильтры и `--board` видят «blocked»; два источника истины |

`blocked` — это провал исполнения, `awaiting_spec` — штатная пауза человека.
Смешивать их значит снова получить «blocked, но не blocked» и потерять
однозначность `retry`.

**Схема v6 (`store.ts`).**

- `SCHEMA_VERSION = 6`.
- Пересобрать `board_tasks` (SQLite не меняет CHECK через `ALTER`): создать
  новую таблицу с CHECK, включающим `awaiting_spec`; скопировать все строки;
  удалить старую; переименовать; пересоздать все индексы, включая уникальный
  `idx_board_tasks_execution`.
- В v6 **нет** колонок `flow` и `stack_run`. Это не «зарезервировано»: phase 2
  добавит свои поля отдельной миграцией (v7 или additive) вместе с кодом,
  который их читает.
- Одной транзакцией `BEGIN IMMEDIATE`; `user_version = 6`.
- Идемпотентно: повторное открытие v6 не делает ничего; v5→v6 и v4→v6
  проходят; данные, `model`, `attempt`, `execution_ref`, события и команды
  сохраняются. In-place downgrade не поддерживается; перед первой миграцией
  рабочей БД — копия `board.db`.
- `--board` и `--board-graph` на v5-доске должны работать **read-only без
  миграции**: читающие запросы используют `SELECT *`; отсутствующее значение
  `awaiting_spec` в данных трактуется как обычный статус. Пишущие команды
  мигрируют.
- Тест миграции: v5-фикстура с задачами (включая `model` и зависимости) →
  открыть → версия 6, строки/индексы на месте; открыть второй раз — без
  изменений; v4-тест `board.test.ts:103-129` продолжает проходить. Отдельно
  проверить `PRAGMA table_info(board_tasks)`: колонок `flow`/`stack_run` нет.

**Переходы.**

| Из | Действие | В | Кто |
|---|---|---|---|
| `backlog` | `await-spec` | `awaiting_spec` | человек |
| `awaiting_spec` | `spec-ready` (спека готова) | `backlog` | человек/лид |
| `awaiting_spec` | `cancel` | `cancelled` | человек/лид |
| `awaiting_spec` | `claim/start/submit/accept/rework/retry/block` | — | `invalid_transition` |
| `running`/`claimed` | `await-spec` | — | `invalid_transition` в phase 1 |

- `await-spec` из `backlog`: просто парковка идеи; статус меняется, claim/lease
  не создаются, `attempt` не меняется, `execution_ref` не нужен. Повторный
  `await-spec` на уже `awaiting_spec` — `invalid_transition` (не тихий no-op).
- `await-spec` из `running`/`claimed` **не входит** в phase 1: это переход
  раннера мини-стека, который сам останавливает `discover` и сохраняет
  checkpoint. Без мини-стека у него нет корректного владельца lease.
- `spec-ready`: только из `awaiting_spec`; переводит в `backlog`, **не меняет
  `attempt`** (это не попытка исполнения), очищает claim/lease/`execution_ref`
  (если они остались); `result_summary`/artifacts не трогает. Не читает и не
  пишет `SPEC.md`, не считает hash, не требует approval. Операция — одна
  транзакция БД, без файлового окна; повторная команда вне `awaiting_spec` даёт
  `invalid_transition`, а не тихое повторение.
- `spec-ready` не зовёт модель, не создаёт сессию, не запускает прогон и не
  тратит деньги. Следующий `--team-run`/`--resume` берёт карточку как обычную
  backlog-задачу.
- `cancel` из `awaiting_spec` разрешён; `cancel` уже умеет освобождать
  claim/lease и писать событие.
- События: `task/awaiting-spec` и `task/spec-ready` в той же транзакции; payload
  содержит `previousStatus` (без текста SPEC и без пути). Wake не создаётся:
  это человеческая пауза, а не уведомление ведущего.
- `--board-message` на `awaiting_spec` разрешён; заметка видна в блоке.

**`--team-run`.**

- `selectReadyTasks` уже игнорирует всё, кроме `backlog`/просроченного
  `claimed`, поэтому `awaiting_spec` не берётся; `planTeamTasks` тоже
  пропускает (`team.ts:281-283`). Сессия не создаётся.
- `waiting` (очередь team) не включает `awaiting_spec`: это не «работа ждёт
  исполнителя», а «человек должен подготовить спеку».
- `TeamRunResult` получает `awaitingSpec`; в итоговой строке печатается
  `awaiting_spec=<n>`.
- `recordStatus`/`team.json.status` не должны говорить `succeeded`, пока есть
  `awaitingSpec > 0`: это `waiting`. Приоритет ошибок сохраняется:
  `interrupted` → `failed` → `waiting`; `awaitingSpec` учитывается только в
  ветке `waiting`. Старые `team.json` без `awaitingSpec` читаются как 0;
  битое значение — `invalid_checkpoint`.
- `teamExitCode`: `1` — ошибки/потолок (как сейчас); `2` — есть
  `awaiting_spec`, потому что человеку есть что решать; `0` — если нет ни
  ошибок, ни `review`/`blocked`/`waiting`, ни `awaiting_spec`.
- `--resume` не трогает `awaiting_spec` (recovery смотрит только `running`,
  `team.ts:1024-1094`); обычный resume продолжает остальные карточки.
- `closeTeam` отказывает, пока есть `awaiting_spec` (он не terminal,
  `board.ts:374-385`). Это правильно: команда не закрыта, пока идея ждёт
  решения.
- Если `--team-tasks` явно называет `awaiting_spec`-карточку — предупреждение
  в прогрессе, но не ошибка: карточка просто не берётся.

**`--board`.**

- Внутри каждой команды `awaiting_spec`-задачи печатаются отдельным блоком
  **до** остальных и не дублируются в общем списке:
  ```text
  awaiting spec:
    bt-… Название (attempt 1) @assignee
      approve: deus --board-task spec-ready --board-id bt-…
  ```
- Если assignee нет — только строка задачи. Путь к SPEC не печатается: phase 1
  не хранит его. `spec: missing` и `spec:` не появляются.
- Если в команде только `awaiting_spec`-задачи, печатается только блок
  `awaiting spec`, без `(no tasks)`. `(no tasks)` — только когда задач нет
  вообще.
- Заметки `task/human-message` печатаются после строки задачи, как в §5.2.
- `--board` остаётся read-only и не создаёт `.deus`.

### 5.4. CLI phase 1

Добавляются только:

- `--board-graph` (+ новые `--board-status`, `--board-team` как фильтр графа,
  существующий `--json`);
- `--board-message` (+ `--board-id`, `--board-actor`);
- `--board-task await-spec`;
- `--board-task spec-ready`;
- блок `awaiting spec` в `--board`.

`--board-flow` не добавляется. `--board-task` не получает внутренних
mini-stack-действий. Help/README перечисляют только phase 1-флаги.

## 6. Deferred: phase 2 — карточка-мини-стек

Этот раздел фиксирует отложенное, чтобы phase 1 не потеряла контекст. **Ни один
пункт здесь не является активным требованием или критерием приёмки phase 1.**

**Что отложено:**

- `flow=stack|stack_strict` и `--board-flow`; карточка-мини-стек
  `discover → approval → planning → plan_review → implementing` внутри
  `.deus/runs/<runId>/<taskId>/`.
- `src/v2/card-stack.ts`, `src/v2/card-checkpoint.ts`, `card.json`.
- Auto-approval при пустых вопросах; `spec-ready` с approval hash/checkpoint;
  `confirmSpecStatus`/SHA-256 в карточном пути.
- `stack_run` на доске, первый `card.json` до платной сессии, cross-run resume,
  матрица `phase`/approval, восстановление после падения между `card.json` и
  статусом.
- Стоимость вложенных сессий: `onUsage`, `agentUsage` по ролям,
  reconciliation `card.json`/`team.json`, per-agent budget для мини-стека.
- Q1 (opt-in), Q3 (когда пауза после `discover`), Q4 (объём v1), Q5 (модели
  ролей и `assignee`/`model` только implementer).
- C8 baseline team run и его evidence.
- Внутренние карточки, внутренний gate, внешний merge/accept мини-стека,
  изоляция провала stack-карточки.

**Почему отложено:** отчёты ревью 1–3 показывают, что это отдельный lifecycle
с собственными durability/стоимость/resume-инвариантами; он не нужен для графа,
заметки и ручной паузы. Смешение уже приводило к Critical по `stack_run`,
потере checkpoint, двойному/потерянному счёту стоимости и противоречивой
матрице resume.

**Где смотреть при возврате:**

- `DESIGN-BOARD-IDEAS.md` §5.3 (шаг 3, мини-стек);
- `PLAN.md` C9–C12b (отложенные карточки; текущий PLAN подлежит переработке
  planner'ом под phase 1);
- `.context/plan-review-report.md`, `-2`, `-3` — полный список Critical/Major/
  Minor;
- `SPEC.md` §0, §6, §11 — решение о выносе и открытые решения phase 2.

**Схема phase 2.** Если понадобятся `flow`/`stack_run`, phase 2 принимает
отдельное решение: v7-rebuild или additive-миграция. В v6 они не
резервируются. Это осознанно: мёртвое поле без writer'а и поведения запрещено.

## 7. Non-goals

- **Deferred phase 2:** `flow=stack|stack_strict`, карточка-мини-стек,
  `card-stack.ts`, `card-checkpoint.ts`, `card.json`, auto-approval, approval
  hash, `stack_run`, cost reconciliation, `onUsage`, Q1/Q3/Q4/Q5, C8 baseline
  team run, внутренние карточки и внешний merge/accept мини-стека.
- Шаг 4 из `DESIGN-BOARD-IDEAS.md` §5: финальный gate после мержа N фич.
- Миссии, фазы, mission contract, Steward, drift-лог.
- Conductor-режим (`DESIGN-CONDUCTOR-MODE.md`), LLM-дирижёр и управление
  живыми сессиями.
- V1 DAG (`src/dag/`), `DAGEngine`, `TaskManager` V1.
- Универсальный DAG с параллельными change-задачами в одном worktree и
  неограниченный fan-out (`DESIGN-LONG-HORIZON.md` §8.6).
- Визуальный UI/холст, mermaid-редактор, Electron.
- Иерархия «фича/милстоун» выше карточки; в phase 1 достаточно `depends_on`.
- Чтение/запись `SPEC.md`/`PLAN.md` карточки, approval hash, путь к SPEC на
  доске.
- Отправка `--board-message` в живую сессию, `messageTask`, wake/outbox и
  обход бюджета.
- Автоматический `accept` агентом, ослабление gate, параллельный merge.
- Автоматический paid live-прогон без подтверждения бюджета.
- Изменение `deus.json`, `.opencode/**`, V1, дизайн-документов и архивов.

## 8. Данные, состояние, инварианты (design brief)

### 8.1. Состояния доски

`BoardStatus` после v6:

```text
backlog | claimed | running | review | done | blocked | cancelled | awaiting_spec
```

Разрешённые переходы phase 1 (кроме уже существующих):

| Из | В | Кто | Событие |
|---|---|---|---|
| `backlog` | `awaiting_spec` | человек | `task/awaiting-spec` |
| `awaiting_spec` | `backlog` | человек/лид (`spec-ready`) | `task/spec-ready` |
| `awaiting_spec` | `cancelled` | человек/лид | `task/cancelled` |

Запрещённые состояния непредставимы через CHECK; запрещённые переходы —
`invalid_transition`. `awaiting_spec` не имеет claim/lease: это пауза, а не
исполнение. `running`/`claimed` → `awaiting_spec` в phase 1 запрещён и
отложен в phase 2.

### 8.2. Карточка-мини-стек (deferred)

В phase 1 **нет** `card.json` и внутренней фазы. `awaiting_spec` — это только
board-статус; следующая попытка после `spec-ready` — обычный backlog-путь team.
Любая модель `card.json.phase`/`stack_run` — phase 2, см. §6.

### 8.3. Инварианты

1. **Один ready-предикат.** Граф и `selectReadyTasks` используют один чистый
   helper; тест на одной доске доказывает совпадение ready-множеств и порядка
   (критерий `DESIGN-BOARD-IDEAS.md` §5).
2. **Доска — source of truth статуса.** `awaiting_spec`/`done`/`blocked` на
   доске решают, можно ли запускать; внешней `card.json`-фазы в phase 1 нет.
3. **Один writer.** Статусы/события пишет только `Board`; `SPEC.md` пишет
   человек (или внешний stack), доска его не трогает.
4. **Пауза не держит worktree/lease.** `awaiting_spec` не имеет claim/lease и
   не зависит от worktree.
5. **Заметка не меняет статус.** `task/human-message` — журнал; `promptFor`
   читает только человеческие сообщения и rework-заметки, не раннерские
   `task/message`.
6. **Миграция атомарна и идемпотентна.** v5→v6 в одной транзакции; повторное
   открытие не меняет данные; read-only v5 работает без миграции; v6 не
   содержит `flow`/`stack_run`.
7. **Пауза не считается работой.** `awaiting_spec` не берётся team, не входит
   в `waiting`, не делает run `succeeded`, даёт exit 2.
8. **`spec-ready` бесплатен и status-only.** Без модели, сессии, прогона,
   расхода, hash и файлового I/O; `attempt` не меняется.
9. **Граф read-only.** `--board-graph` не создаёт `.deus`, не мигрирует, не
   пишет события.
10. **Доверие.** Доска и gate не защищают от злонамеренного агента (README
    «Границы доверия»); `await-spec`/`spec-ready` — UX-гейт, не граница
    безопасности.
11. **Текущий team-путь не меняется.** Одна карточка = одна executor-сессия,
    gate/merge/accept — как сегодня; phase 1 не добавляет внутренний стек.

### 8.4. Границы модулей

- `src/v2/board.ts` — статусы, события, переходы, `dependsOnValid`,
  `addHumanMessage`/`humanMessages`; ничего не знает о stack-фазах, `card.json`
  и SPEC-файлах.
- `src/v2/store.ts` — схема v6 и миграция; единственный владелец `board.db`.
- `src/v2/board-graph.ts` (новый) — чистый builder графа и рендеры
  text/mermaid/JSON; вход — команды/задачи/`now`, без БД; CLI — тонкий adapter.
- `src/v2/team.ts` — общий ready-helper (экспорт, без копии), `promptFor` с
  человеческими заметками, счётчик `awaitingSpec`; мини-стека нет.
- `src/v2/cli.ts` — режимы/флаги, `--board` группировка, JSON графа, итог team.
- `src/v2/README.md` — новые флаги, группы, exit codes, v6.
- `SYSTEM_INVARIANTS.md` — новый C15 «board ideas phase 1».

`board.ts` не знает о stack-фазах и не читает `SPEC.md`. `board-graph.ts` не
пишет в БД. `team.ts` не дублирует ready-логику и не получает mini-stack-кода.

### 8.5. Альтернативы

| Развилка | Выбрано | Отклонено и почему |
|---|---|---|
| `awaiting_spec` | Отдельный статус | `stage` при `blocked`: смешивает провал и паузу, два источника истины |
| Заметка | `task/human-message` | `task/message` + `source`: фильтр по payload легко забыть; раннерские сообщения уже пишутся |
| Схема v6 | Только `awaiting_spec` | `flow`/`stack_run` «на будущее»: мёртвые поля без writer'а, протечка мини-стека в board core |
| Парковка | Только из `backlog` | `running`/`claimed`: нужен lease-владелец мини-стека; в phase 2 |
| `spec-ready` | Status-only, `attempt` не меняется | Approval hash/attempt+1: файловое состояние и lifecycle мини-стека; phase 2 |
| Путь к SPEC | Не хранить и не печатать | Поле `spec_path`: нет source of truth и writer'а; человек пишет спеку внешне |
| Слои/ready | Общий helper с `selectReadyTasks` | Копия логики в графе: неизбежный дрейф |
| Цикл | Диагностика + exit 1 | Игнор/стектрейс: скрывает порчу доски |

### 8.6. Бюджет сложности

- Граф — новый маленький модуль (~200–300 строк) + CLI-рендер; без БД внутри.
- Заметка — один тип события и фильтр в `promptFor`; без новой таблицы.
- `awaiting_spec` — v6 rebuild + 2 перехода + счётчик в team; без нового
  уровня иерархии.
- Мини-стека в phase 1 нет: ни `card-stack.ts`, ни `card.json`, ни
  cost-reconciliation.
- Не добавлять: DAG-движок, новые таблицы, отдельную БД для спек, визуальный
  UI, `flow`/`stack_run`.

## 9. Критерии приёмки phase 1

### Граф

- [ ] Unit: на доске с `done`/`backlog`/`blocked`/`awaiting_spec`/просроченным
      `claimed` и зависимостями множество ID из `--board-graph` ready равно
      `selectReadyTasks(board, teamId)`; порядок совпадает.
- [ ] Живой `claimed` не ready; просроченный lease ready; `awaiting_spec` не
      ready.
- [ ] `--board-graph` печатает слои, ready, waiting, mermaid-блок; mermaid
      содержит все рёбра и валидные ID (`n0`, `n1`, …), кавычки экранированы.
- [ ] `--board-graph --json` парсится `JSON.parse`; есть `teams/nodes/edges/
      layers/ready/waiting/cycles/diagnostics`; `boardCreated` корректен; поля
      `flow` нет.
- [ ] `--board-status blocked,review` показывает только эти статусы; ready-
      флаги узлов не меняются; скрытые зависимости не выдают себя за
      отсутствующие.
- [ ] `--board-status awaiting_spec` показывает только ждущие спеки; после v6.
- [ ] Цикл (self-loop и A↔B) → exit 1, сообщение `cycle: …`, без стектрейса;
      JSON содержит `cycles`/diagnostic.
- [ ] Отсутствующая зависимость и битый `depends_on_json` → diagnostic и
      exit 1; узел не ready.
- [ ] Пустая доска/нет БД → exit 0; `--board-graph` не создаёт `.deus` и не
      меняет `user_version`/события.
- [ ] На v5-доске `--board-graph` работает read-only без миграции.

### Заметка

- [ ] `--board-message` пишет ровно `task/human-message`; `task/message` от
      раннера остаётся отдельным.
- [ ] Статус не меняется; сообщение разрешено на `blocked`/`done`/`cancelled`/
      `awaiting_spec`; пустой текст/неизвестный id → exit 1, события нет.
- [ ] `block` → `--board-message` → `retry` → промпт следующей попытки
      содержит заметку до `Цель:`; `gate failed: …` из `task/message` в промпт
      не попал.
- [ ] `--board` показывает до 3 заметок; после рестарта/повторного открытия
      они на месте.
- [ ] `--board-message` без `.deus` → `not_found`, exit 1, `.deus`/`board.db`
      после ошибки **не созданы**.
- [ ] `--board-message` не создаёт сессию, wake-событие или расход; `--board`
      остаётся read-only.

### `awaiting_spec`

- [ ] v5-база с задачами/`model`/зависимостями мигрирует в v6: строки, статусы,
      индексы и `execution_ref` на месте; повторное открытие идемпотентно.
- [ ] v4→v6 и старый v4-тест `board.test.ts` проходят.
- [ ] `PRAGMA table_info(board_tasks)` на v6 не содержит `flow`/`stack_run`;
      CHECK принимает `awaiting_spec`.
- [ ] `await-spec` из `backlog` работает; `spec-ready` возвращает в `backlog`,
      `attempt` не меняется; `cancel` работает; запрещённые переходы
      (`running`/`claimed`/`blocked`/`review` → `awaiting_spec`, повторный
      `spec-ready`) дают `invalid_transition`.
- [ ] `spec-ready` без файла SPEC всё равно возвращает в `backlog` (phase 1 не
      читает файл); модель/сессия/расход не появляются.
- [ ] `--team-run` с `awaiting_spec` не создаёт сессию, не считает её в
      `waiting`, печатает `awaiting_spec=<n>`, exit 2; только такие карточки —
      тоже exit 2; `team.json.status` — `waiting`, не `succeeded`;
      `team.json.summary.awaitingSpec` равен `n`, старый файл без поля читается
      как 0, битое значение — `invalid_checkpoint`.
- [ ] `awaiting_spec` + ошибка/потолок → `failed`, exit 1 (приоритет ошибки не
      маскируется паузой).
- [ ] `--resume` не меняет `awaiting_spec`; обычный resume продолжает другие
      карточки; `closeTeam` отказывает, пока есть ожидающие.
- [ ] `--board` печатает отдельный блок `awaiting spec` с командой
      `spec-ready` (без пути к SPEC и без `spec: missing`), read-only.
- [ ] `--board-graph` показывает `awaiting_spec` статусом и фильтруется по нему.
- [ ] `--board-flow` отсутствует в help/README; `flow`/`stack_run` не
      появились в схеме.

### CLI, документация, проверки

- [ ] CLI help и README перечисляют ровно phase 1-флаги: `--board-graph`
      (+`--board-status`, `--board-team`, `--json`), `--board-message`,
      `--board-task await-spec`, `--board-task spec-ready`; блок `awaiting spec`
      описан.
- [ ] README «Доска задач» описывает `awaiting_spec`, `--board-graph`,
      `--board-message`, v6 и exit 2; старые разделы не противоречат.
- [ ] `SYSTEM_INVARIANTS.md` C15 фиксирует ready parity, human-message,
      `awaiting_spec` (не taken/не waiting/exit 2), status-only `spec-ready`,
      v6 без `flow`/`stack_run`, read-only граф.
- [ ] `npm run typecheck` — exit 0.
- [ ] `npm test` (или эквивалентный полный прогон) — exit 0; `git diff --check`
      — 0.
- [ ] Unit/CLI-тесты не создают `.deus` у read-only команд и не делают
      платных вызовов.

### Deferred (phase 2) — не критерии приёмки phase 1

Следующие пункты **не проверяются** в phase 1 и не блокируют её:

- Q3(а)–(д): auto-approval, пауза после `discover`, `stack_strict`, hash после
  approval, файловый checkpoint.
- Q5: модели architect/planner/reviewer/verifier и `assignee`/`model` только
  implementer.
- Cost reconciliation, `onUsage`, `agentUsage` по ролям, per-agent budget
  мини-стека.
- `stack_run`, первый `card.json`, cross-run resume, матрица `phase`/approval.
- Внутренние карточки, внутренний gate, внешний merge/accept мини-стека,
  изоляция провала stack-карточки.
- C8 baseline team run и live smoke мини-стека.

## 10. Риски и порядок работ

### Риски phase 1

| Риск | Что может сломаться | Мера |
|---|---|---|
| Rebuild `board_tasks` | Потеря строк/индексов, старая доска не открывается | Одна транзакция, тест v5→v6 + v4→v6, повторное открытие, read-only v5, копия БД |
| Схема «на будущее» | Мёртвые `flow`/`stack_run` без поведения | v6 только `awaiting_spec`; тест `PRAGMA table_info` |
| Дрейф графа и `selectReadyTasks` | Граф врёт, team берёт другое | Один чистый helper, parity-тест на одной доске |
| Цикл/битая зависимость | Зависание или стектрейс | Диагностика, exit 1, тесты self-loop/A↔B/битый JSON |
| `--json` смешивается с логами | Скрипт не парсит | JSON только в stdout, progress в stderr, тест |
| Шум в промпте | Раннерские `task/message` попадают в заметки | Отдельный тип события, фильтр, тест block→message→retry |
| `awaiting_spec` считается работой | Team зависает или делает вид, что задача запущена | Не берётся, не в `waiting`, exit 2, `team.json=waiting` |
| Ошибка маскируется паузой | `team.json=failed`, а exit 0/2 | Приоритет `interrupted → failed → waiting`; тест awaiting+error |
| `spec-ready` воспринимается как approval | Человек думает, что SPEC проверена | Явно: status-only, без hash/файла; approval — phase 2 |
| Read-only команда создаёт доску | `.deus` появляется после `--board-graph`/`--board-message` | `openStoreReadonly`/read-only проверка до writable; тест |
| Старые `team.json` | Resume падает на отсутствующем `awaitingSpec` | Поле optional, absent = 0, битое — `invalid_checkpoint` |

### Deferred lifecycle-риски phase 2

`stack_run`/первый checkpoint, cross-run resume, hash перед implementing/merge,
cost reconciliation, Q5 и внешний merge мини-стека не входят в phase 1; их
риски рассматриваются в phase 2 вместе с кодом. См. §6 и отчёты ревью.

### Порядок карточек phase 1

1. **`--board-graph`** — read-only, без схемы; вводит общий ready-helper и
   parity-тест. Даёт инструмент смотреть доску для остальных шагов.
2. **`--board-message`** — тип события, `promptFor`, вывод `--board`; без
   схемы, независимо.
3. **`awaiting_spec`** — v6 (только CHECK), переходы, `teamExitCode`/`team.json`,
   группировка `--board`, тесты миграции.
4. **Документация и проверки** — README, C15, typecheck/full test.

C8 baseline team run, мини-стек и его интеграция — phase 2.

## 11. Решения phase 1 и deferred-решения phase 2

### Phase 1 (применяется)

| # | Вопрос | Решение |
|---|---|---|
| P1 | Как сделать паузу «ждёт спеку»? | Отдельный статус `awaiting_spec`, ручная парковка из `backlog`, `spec-ready` возвращает в `backlog`. |
| P2 | Что делает `spec-ready`? | Только переход статуса + событие; без модели, сессии, прогона, расхода, hash, файла. `attempt` не меняется. |
| P3 | Что добавляет v6? | Только `awaiting_spec` в CHECK; никаких `flow`/`stack_run`. |
| P4 | Где путь к SPEC? | Нигде: phase 1 не хранит и не печатает его; человек пишет спеку внешне. |
| P5 | Можно ли парковать `running`/`claimed`? | Нет; это переход мини-стека, phase 2. |
| P6 | Как считается пауза в team? | `awaitingSpec` в результате/`team.json`; не `waiting`; exit 2; `team.json.status=waiting`, если нет ошибок. |
| P7 | Что с Q2? | `spec-ready` бесплатен (P2). Approval hash — phase 2. |

### Deferred / decisions for phase 2

Эти решения **не применяются** к phase 1; они перенесены вместе с мини-стеком.

| # | Вопрос | Статус в phase 2 |
|---|---|---|
| Q1 | Мини-стек для всех карточек или opt-in? | Отложено; ранее подтверждён opt-in `flow=stack`, но в phase 1 `flow` нет. |
| Q3 | Когда карточка встаёт в `awaiting_spec` после `discover`? | Отложено; auto-approval/`stack_strict` — phase 2, к phase 1 не применяется. |
| Q4 | Мини-стек v1 — до карточек или полный stack? | Отложено; phase 2. |
| Q5 | Что означает `assignee`/`model` на stack-карточке? | Отложено; phase 2. |

Q2 остаётся в phase 1 как P7 (`spec-ready` бесплатен, без approval hash); его
approval/checkpoint-часть уходит в phase 2. Ранее подтверждённые Q1/Q3/Q4/Q5 не
отменяются, но их реализация и проверка относятся к phase 2. В phase 1 они не
являются acceptance и не должны влиять на код.

## 12. Влияние на файлы, схему и инварианты

### Файлы phase 1

| Файл | Изменение |
|---|---|
| `src/v2/store.ts` | `SCHEMA_VERSION = 6`; rebuild `board_tasks`; CHECK с `awaiting_spec`; идемпотентная миграция; без `flow`/`stack_run` |
| `src/v2/board.ts` | `BoardStatus += awaiting_spec`; `dependsOnValid`; `awaitSpec`/`markSpecReady` (status-only); `addHumanMessage`/`humanMessages`; переходы/события; read-only совместимость v5 |
| `src/v2/board-graph.ts` | Новый: `buildTeamGraph`, `renderGraphText`, `renderGraphMermaid`, JSON; общий ready-helper |
| `src/v2/team.ts` | Общий ready-helper (без копии), `promptFor` с человеческими заметками, `awaitingSpec` в результате/exit/`team.json`; мини-стека нет |
| `src/v2/cli.ts` | `--board-graph` (+`--board-status`, `--board-team`, `--json`), `--board-message`; `await-spec`/`spec-ready`; группировка и заметки `--board`; итог team |
| `src/v2/README.md` | Разделы: граф, заметки, `awaiting_spec`, v6, новые коды/флаги |
| `SYSTEM_INVARIANTS.md` | Новый C15 «board ideas phase 1»: ready parity, human-message, awaiting_spec, status-only spec-ready, v6, read-only граф |
| `src/__tests__/v2/` | `board-graph.test.ts`; расширить `board.test.ts`, `cli-board.test.ts`, `team.test.ts`, `cli-team.test.ts` |

**Не входят в активный список phase 1:** `src/v2/card-stack.ts`,
`src/v2/card-checkpoint.ts`, изменения `src/v2/stack.ts`, `card.json`,
`CodingTeamOptions` и mini-stack-ветки `team.ts`/`cli.ts`. Они перечислены
только в §6.

### Схема

```text
board.db v6
  board_tasks.status CHECK (... , 'awaiting_spec')
```

- Новых колонок нет. `flow`/`stack_run` не добавляются; phase 2 принимает
  отдельное решение.
- События: новые типы `task/human-message`, `task/awaiting-spec`,
  `task/spec-ready`; схема `board_events` не меняется.
- `team.json`: `summary.awaitingSpec` optional (старые файлы = 0, битое
  значение — `invalid_checkpoint`); `TeamRunResult.awaitingSpec`. Отдельного
  `card.json` нет.

### Инварианты и совместимость

- C3/C5: phase 1 не меняет stack approval/hash; `confirmSpecStatus` не
  вызывается из доски.
- C7/C14: стоимость и `agentUsage` team не меняются; `awaiting_spec` не создаёт
  сессию/расход.
- C8: resume team не трогает `awaiting_spec`; running recovery остаётся.
- C11: unit/integration — основной гейт; платный live smoke не требуется.
- V1 и `src/dag/` не трогаются.
- Старые `board.db` v4/v5 мигрируют; старые `team.json` без `awaitingSpec`
  читаются как 0; старые `run.json` stack не меняются.

## 13. Подтверждённые границы

- **Scope phase 1 подтверждён 2026-12-06.** Это сужение ранее подтверждённой
  задачи, а не новый черновик; `Status: confirmed` сохраняется.
- Мини-стек, `flow`, `stack_run`, `card.json`, cost reconciliation, Q1/Q3/Q4/Q5
  и C8 baseline team run отложены в phase 2 и не являются активными
  требованиями/acceptance.
- Phase 1 не оценивает стоимость мини-стека и не запускает платные прогоны.
- Phase 1 не проектирует визуальный UI, conductor, миссии и шаг 4.
- Phase 1 не меняет `deus.json`, `.opencode/**`, V1, дизайн-документы и архивы;
  `PLAN.md` и отчёты ревью не переписываются этим SPEC.
