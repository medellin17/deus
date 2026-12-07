# Code verification — board core phase 1 (C9)

- **Карточка:** C9 «Полная верификация phase 1» (`PLAN.md`, Type: mechanical)
- **Дата:** 2026-12-07
- **HEAD:** `2190bda` `feat(v2): board core phase 1 — graph, notes, awaiting_spec`
- **SPEC:** `SPEC.md`, `Status: confirmed`, phase 1; §9 «Критерии приёмки phase 1»
- **PLAN:** `PLAN.md`, `Status: accepted — phase 1`
- **Схема:** v6, `awaiting_spec`, `--board-graph`, `--board-message`, `await-spec`/`spec-ready`
- **Объём:** только верификация C1–C8, код не менялся.

**Verdict: pass**

```text
Defect class: none
```

Live smoke: **not required** — платные/живые прогоны вне scope C9; fake-executor и
unit/integration покрывают сценарии путей (`PLAN.md` C9 «Зачем?»).

---

## 1. Базовые проверки (команды, exit code, числа)

| Команда | Exit | Ключевые числа / вывод |
|---|---|---|
| `npm run typecheck` (`tsc --noEmit`) | 0 | пусто (без ошибок) |
| `npm test` (`node --import tsx --test "src/__tests__/**/*.test.ts"`) | 0 | `tests 825`, `suites 122`, `pass 825`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 19545.5` |
| `git diff --check` | 0 | пусто |
| `git status --short` | 0 | пусто, `status-lines=0` |
| `git rev-parse --short HEAD` | 0 | `2190bda` |

Полный лог тестов: `/tmp/opencode/c9-smoke/test.log`, хвост:

```text
ℹ tests 825
ℹ suites 122
ℹ pass 825
ℹ fail 0
ℹ duration_ms 19545.542076
```

### Точечные targeted-прогоны (fake executor, без живой модели)

| Файл / фильтр | Exit | Итог |
|---|---|---|
| `team.test.ts` — human note / awaiting_spec / resume / closeTeam / checkpoint | 0 | `tests 7`, `pass 7`, `fail 0` |
| `cli-board.test.ts` — awaiting_spec note/ready/spec-ready/graph filter/parity | 0 | `tests 5`, `pass 5`, `fail 0` |
| `cli-team.test.ts` — `awaiting_spec` в stdout | 0 | `tests 1`, `pass 1`, `fail 0` |
| `board.test.ts` — миграции v4/v5→v6, readonly, переходы `awaiting_spec` | 0 | `tests 11`, `pass 11`, `fail 0` |
| `board-graph.test.ts` — ready parity, cycles, corrupt JSON, mermaid, status-фильтр | 0 | `tests 10`, `pass 10`, `fail 0` |

---

## 2. Ручной read-only smoke (C9)

Фикстуры: `/tmp/opencode/c9-smoke/{noboard,board6,v5,bad}`. Код/`SPEC.md`/`PLAN.md`
не изменялись.

### 2.1 Нет доски — exit 0, `.deus` не создан

| Команда | Exit | Вывод |
|---|---|---|
| `cli --board` | 0 | `board: not created yet` |
| `cli --board-graph` | 0 | `board: not created yet` |
| `cli --board-graph --json` | 0 | JSON: `"boardCreated": false`, `"teams": []`, `"diagnostics": []` |
| `ls -la <dir>` | — | `.deus` отсутствует (каталог пуст) |

### 2.2 v5-доска — read-only без миграции

Фикстура: реальная v6-доска, приведённая к v5 (`CHECK` без `awaiting_spec`),
`journal_mode=DELETE`, `user_version=5`.

| Проверка | Результат |
|---|---|
| `cli --board-graph` | exit 0, печатает ready/слой/mermaid |
| `sha256sum board.db` до/после | побайтово одинаков (`DB-BYTES-UNCHANGED`) |
| `PRAGMA user_version` после | `5` (не изменился) |
| файлы `.deus` после | только `board.db` + `.gitignore`; без `-wal`/`-shm` |

Тест-дубль: `board.test.ts` «does not create a board in readonly mode» — pass.

### 2.3 Цикл / missing / битый JSON — exit 1 без стектрейса

Инъекция в `depends_on_json`: self-loop, A↔B, отсутствующий id, `{not json`.

`cli --board-graph` → **exit 1**, stderr:

```text
error: cycle: bt-71d1b259524b -> bt-71d1b259524b
error: cycle: bt-69250b87e214 -> bt-2f5be738fe04 -> bt-69250b87e214
error: missing_dependency: bt-f0c319d1da27 is missing bt-does-not-exist
error: invalid_dependency_json: bt-bd935874b166 depends_on_json is not a string array
```

`grep -E "^    at |Cannot read|TypeError|ReferenceError"` → `NO-STACKTRACE`.

`cli --board-graph --json` → exit 1; `teams[].cycles` =
`[["bt-71d1…"],["bt-6925…","bt-2f5b…"]]`; `diagnostics` =
`cycle,cycle,missing_dependency,invalid_dependency_json`.

### 2.4 `--json` и mermaid (валидная доска)

`--board-graph --json` парсится; `boardCreated=true`; у команды есть
`nodes/edges/layers/ready/waiting/unresolved/cycles/missingDependencies`,
у доски — `version/generatedAt/boardCreated/teams/diagnostics`.
`JSON.stringify(g).includes('flow')` → `false`; `stack_run` → `false`.
`ready=["bt-65e9…"]`, `waiting=["bt-6432…"]`, ребро
`{from:bt-65e9…, to:bt-6432…}`.

mermaid (фрагмент):

```text
flowchart TD
  n0["bt-65e917f53862 Alpha \"quoted\" (backlog)"]
  n1["bt-6432786cdf16 Beta (backlog)"]
  n2["bt-6a03d38120ce Gamma spec (awaiting_spec)"]
  n0 --> n1
```

Есть `flowchart TD`, ID `n0…`, все рёбра, кавычки экранированы (`\"`).

### 2.5 v6 `awaiting_spec` — фильтр и блок `--board`

- `cli --board-graph --board-status awaiting_spec` → exit 0, ready `0`,
  единственный узел — `[awaiting_spec] Gamma spec — ждёт спеку`; в полном
  графе остальные задачи остаются.
- `cli --board` → отдельный блок:

```text
  awaiting spec:
  bt-6a03d38120ce Gamma spec (attempt 1)
  approve: deus --board-task spec-ready --board-id bt-6a03d38120ce
```

Пути к `SPEC` и маркера `spec: missing` нет. Read-only (открытие readonly).

### 2.6 `--board-message`: статус, событие, лимит, ошибки

| Сценарий | Exit | Результат |
|---|---|---|
| заметка на `awaiting_spec` | 0 | `task …: note added`; статус `awaiting_spec`, `attempt 1` |
| 5 заметок → `--board` | 0 | показаны 3 последние (`note 2/3/4`), persists после повторного открытия |
| события | — | `task/human-message` = `5`; статус не менялся |
| пустой текст | 1 | `error: invalid_input: --board-message must not be empty` |
| неизвестный id | 1 | `error: not_found: task not found: bt-nope` |
| нет `.deus` | 1 | `error: not_found: board is not created yet: …/.deus/board.db`; `.deus` не создан |

Разделение `task/human-message` vs `task/message` и «заметка до `Цель:`» —
`team.test.ts` «puts a human note after block and retry before the goal»: pass
(промпт содержит заметку до `Цель:`, `gate failed:` в промпт не попал,
событий `task/human-message`=1, `task/message`=1).

### 2.7 `spec-ready` / запрещённые переходы

| Сценарий | Exit | Результат |
|---|---|---|
| `spec-ready` из `awaiting_spec` | 0 | `status: backlog`, `attempt` остался `1`; файла `SPEC.md` нет |
| `await-spec` из `running` | 1 | `error: invalid_transition: cannot await spec for a task in status running` |

Тесты-дубли: «parks a backlog task in awaiting_spec without a claim or attempt
bump», «rejects await-spec from every non-backlog status and on repeat»,
«markSpecReady returns to backlog, keeping attempt and evidence», «rejects
spec-ready outside awaiting_spec», «cancels an awaiting_spec task», «forbids
claim/start/submit/accept/rework/retry/block from awaiting_spec» — pass.

### 2.8 Team `awaiting_spec` (fake executor)

| Тест | Exit | Проверяет |
|---|---|---|
| «parks an awaiting_spec task without a session and reports exit 2» | 0 | `calls.length=0` (нет сессии), `awaitingSpec=1`, `waiting=0`, `teamExitCode=2`, `team.json.status="waiting"`, `summary.awaitingSpec=1` |
| «keeps a resume off awaiting_spec and continues the other tasks» | 0 | resume не трогает паузу, остальные карточки идут |
| «lets a cost cap win over an awaiting_spec pause» | 0 | ошибка/потолок приоритетнее паузы |
| «refuses closeTeam while a task awaits a spec» | 0 | `closeTeam` отказывает |
| «reads an old checkpoint without awaitingSpec as zero» | 0 | старый `team.json` без поля → `0` |
| «refuses a checkpoint with a malformed awaitingSpec count» | 0 | `invalid_checkpoint` / `summary.awaitingSpec` |
| `cli-team` «prints the awaiting_spec count on stdout» | 0 | строка `awaiting_spec=<n>` |
| `cli-team` unit `teamExitCode` | — | `awaitingSpec=1→2`, `+errors→1`, `+costCapped→1` |

### 2.9 `PRAGMA table_info(board_tasks)`

```
columns = board_task_id, team_id, title, goal, done_when, assignee, workspace,
          model, status, priority, depends_on_json, execution_ref, result_summary,
          blocked_reason, artifacts_json, verification_json, created_by, claim_token,
          lease_until, attempt, created_at, updated_at, claimed_at, finished_at, last_event_id
user_version = 6
has flow / stack_run = false
```

`CHECK` принимает `awaiting_spec` — подтверждено успешным `await-spec`
(раздел 2.5) и тестами миграции.

### 2.10 Отсутствие deferred-полей

- `grep -rn "board-flow" src/v2/cli.ts src/v2/README.md README.md` → `NO-BOARD-FLOW`.
- `grep -nE "\bflow\b|stack_run" src/v2/store.ts` (без комментариев) → `NO-FLOW-COLUMNS`.
- Полный `--json` не содержит `flow`/`stack_run`.

---

## 3. Маппинг критериев SPEC §9

Статус: `ПОДТВЕРЖДЕНО` = выполнена команда/тест с exit 0 и проверен вывод.

### 3.1 Граф

| # | Критерий | Evidence | Статус |
|---|---|---|---|
| G1 | ready из `--board-graph` = `selectReadyTasks`, порядок совпадает | `board-graph.test.ts` «matches selectReadyTasks by ID and order on a mixed board»; smoke §2.4 `ready` | ПОДТВЕРЖДЕНО |
| G2 | live `claimed` не ready; просроченный lease ready; `awaiting_spec` не ready | `board-graph` «keeps ready an allowlist…», `team` «takes over a claim whose lease expired»; smoke §2.5 ready=0 для awaiting_spec | ПОДТВЕРЖДЕНО |
| G3 | граф печатает layers/ready/waiting/mermaid; все рёбра, `n0…`, кавычки экранированы | smoke §2.4; `board-graph` «uses n0… ids, escapes quotes and keeps all edges» | ПОДТВЕРЖДЕНО |
| G4 | `--json` парсится; ключи; `boardCreated`; нет `flow` | smoke §2.4 | ПОДТВЕРЖДЕНО |
| G5 | `--board-status blocked,review` только эти статусы; ready-флаги узлов не меняются; скрытые зависимости не фейкуются | `board-graph` «shows hidden dependencies after a status filter», «removes hidden nodes and edges but keeps the flags» | ПОДТВЕРЖДЕНО |
| G6 | `--board-status awaiting_spec` после v6 | smoke §2.5; `cli-board` «filters the graph by --board-status awaiting_spec after v6» | ПОДТВЕРЖДЕНО |
| G7 | цикл (self-loop, A↔B) → exit 1, `cycle: …`, без стектрейса; JSON `cycles`/diagnostic | smoke §2.3; `board-graph` «reports self-loops and A<->B» | ПОДТВЕРЖДЕНО |
| G8 | missing dep / битый `depends_on_json` → diagnostic, exit 1, узел не ready | smoke §2.3; `board-graph` «marks corrupt depends_on_json unresolved and not ready», «fails closed…» | ПОДТВЕРЖДЕНО |
| G9 | пустая доска/нет БД → exit 0; `.deus`/`user_version`/события не меняются | smoke §2.1, §2.2; `board` «does not create a board in readonly mode» | ПОДТВЕРЖДЕНО |
| G10 | v5-доска `--board-graph` read-only без миграции | smoke §2.2 (hash + `user_version=5`) | ПОДТВЕРЖДЕНО |

### 3.2 Заметка

| # | Критерий | Evidence | Статус |
|---|---|---|---|
| N1 | `--board-message` пишет ровно `task/human-message`; `task/message` отдельно | smoke §2.6 (5 human-message, статус цел); `team` «puts a human note…» | ПОДТВЕРЖДЕНО |
| N2 | статус не меняется; разрешено на blocked/done/cancelled/awaiting_spec; пустой/неизвестный → exit 1, без события | smoke §2.6 (awaiting_spec, пустой, unknown); `board` «records a human message in any status» | ПОДТВЕРЖДЕНО |
| N3 | `block → message → retry`: заметка до `Цель:`, `gate failed:` не попал | `team` «puts a human note after block and retry before the goal» | ПОДТВЕРЖДЕНО |
| N4 | `--board` до 3 заметок; после рестарта/повторного открытия на месте | smoke §2.6 (5 заметок → 3 последние, повторное открытие) | ПОДТВЕРЖДЕНО |
| N5 | без `.deus` → `not_found`, exit 1; `.deus`/`board.db` не созданы | smoke §2.6 | ПОДТВЕРЖДЕНО |
| N6 | не создаёт сессию/wake/расход; `--board` read-only | `--board`/`addHumanMessage` идут через readonly/probe-путь; smoke §2.1, §2.2; сессионных вызовов в board-пути нет | ПОДТВЕРЖДЕНО |

### 3.3 `awaiting_spec`

| # | Критерий | Evidence | Статус |
|---|---|---|---|
| A1 | v5→v6: строки/статусы/индексы/`execution_ref` на месте; повторное открытие идемпотентно | `board` «migrates a v5 board to v6 preserving rows, indexes and events», «is idempotent across reopen» | ПОДТВЕРЖДЕНО |
| A2 | v4→v6 и старый `board.test.ts` проходят | `board` «migrates a v4 board with a nullable model column»; полный `npm test` 825 pass | ПОДТВЕРЖДЕНО |
| A3 | `PRAGMA table_info` без `flow`/`stack_run`; CHECK принимает `awaiting_spec` | smoke §2.9; `await-spec` успешен (smoke §2.5) | ПОДТВЕРЖДЕНО |
| A4 | `await-spec` из backlog; `spec-ready`→backlog, `attempt` цел; `cancel`; запрещённые переходы `invalid_transition` | smoke §2.7; `board` 5 тестов переходов | ПОДТВЕРЖДЕНО |
| A5 | `spec-ready` без файла SPEC → backlog; модель/сессия/расход не появляются | smoke §2.7 (SPEC нет); `board` «markSpecReady returns to backlog…» | ПОДТВЕРЖДЕНО |
| A6 | team: нет сессии, не `waiting`, `awaiting_spec=<n>`, exit 2; только такие — тоже 2; `team.json.status=waiting`; `summary.awaitingSpec=n`; старый=0; битый=`invalid_checkpoint` | smoke §2.8: `team` park/resume/cap + checkpoint tests; `cli-team` stdout/exit-code | ПОДТВЕРЖДЕНО |
| A7 | `awaiting_spec` + ошибка/потолок → `failed`, exit 1 (ошибка не маскируется паузой) | `team` «lets a cost cap win over an awaiting_spec pause»; `cli-team` `teamExitCode({awaitingSpec:1,errors:1})=1` | ПОДТВЕРЖДЕНО |
| A8 | `--resume` не трогает паузу; resume продолжает другие; `closeTeam` отказывает | `team` «keeps a resume off awaiting_spec…», «refuses closeTeam while a task awaits a spec» | ПОДТВЕРЖДЕНО |
| A9 | `--board` — отдельный блок `awaiting spec` с `spec-ready`, без пути к SPEC, read-only | smoke §2.5 | ПОДТВЕРЖДЕНО |
| A10 | `--board-graph` показывает `awaiting_spec` статусом и фильтруется | smoke §2.5; `cli-board` фильтр-тест | ПОДТВЕРЖДЕНО |
| A11 | `--board-flow` нет в help/README; `flow`/`stack_run` нет в схеме | smoke §2.10 (`NO-BOARD-FLOW`, `NO-FLOW-COLUMNS`) | ПОДТВЕРЖДЕНО |

### 3.4 CLI, документация, проверки

| # | Критерий | Evidence | Статус |
|---|---|---|---|
| D1 | help/README перечисляют ровно phase 1-флаги; блок `awaiting spec` описан | `cli.ts` help (строки 171–202); `src/v2/README.md` (awaiting_spec/graph/message/exit 2/board.db) | ПОДТВЕРЖДЕНО |
| D2 | README «Доска задач»: `awaiting_spec`, `--board-graph`, `--board-message`, v6, exit 2; старые разделы не противоречат | `src/v2/README.md` строки 583–605; отчёт C8 (не переаудировался по указанию задачи) | ПОДТВЕРЖДЕНО (C8) |
| D3 | `SYSTEM_INVARIANTS.md` C15 фиксирует ready parity, human-message, awaiting_spec, status-only `spec-ready`, v6 без flow, read-only граф | `SYSTEM_INVARIANTS.md` §«Orchestration C15 — board ideas phase 1» (394–414) | ПОДТВЕРЖДЕНО (C8) |
| D4 | `npm run typecheck` — exit 0 | §1 | ПОДТВЕРЖДЕНО |
| D5 | `npm test` — exit 0; `git diff --check` — 0 | §1 | ПОДТВЕРЖДЕНО |
| D6 | Unit/CLI-тесты не создают `.deus` у read-only и не делают платных вызовов | smoke §2.1/§2.2; полный прогон 825 pass без сети/живой модели | ПОДТВЕРЖДЕНО |

---

## 4. Проходы F / G / H

### F. Соответствие плану
- C1–C8 реализованы; C9 — только отчёт, кода не касается.
- Все команды C9 выполнены, exit 0 (кроме намеренно красных negative-smoke,
  ожидаемый exit 1).
- Расхождений «код вне плана» не выявлено. Deferred phase 2 (`flow`,
  `stack_run`, `--board-flow`, card-stack) отсутствует в схеме и CLI.

### G. Регрессии
- **Кто вызывает изменённый код:** `--board`/`--board-graph`/`--board-message`/
  `--board-task` — отдельные CLI-ветки (`cli.ts` 2071–2089); схема читается
  через `openStoreReadonly` (без миграции) и `openStore` (идемпотентная
  миграция). README/инварианты обновлены (C8).
- **Контракты:** `BoardGraph`/`TeamGraph` — аддитивные поля; существующие
  вызовы `listTeamTasks`/`selectReadyTasks` не меняют сигнатуры (parity-тесты).
- **Деградация:** нет сети/внешнего сервиса на путях графа/заметки; ошибки
  БД → `BoardError` с exit 1, без стектрейса (smoke §2.3, §2.6).
- **Скрытое состояние:** единственный писатель — `Board`/SQLite; read-path
  побайтово не меняет файл (smoke §2.2).
- Регрессий не выявлено.

### H. Качество
- Проглоченных исключений/отладочного мусора в проверенных путях не найдено.
- Дифф не выходит за пределы задачи; дерево чистое (`git status` пуст).
- Наблюдаемость: exit codes + сообщения (`cycle:`/`missing_dependency:`/
  `invalid_dependency_json:`/`invalid_transition:`/`not_found:`), события
  `task/human-message`, `team.json.summary.awaitingSpec`.

---

## 5. Находки

- `[Critical]`: нет.
- `[Major]`: нет.
- `[Minor]`:
  1. В SPEC §9 JSON-ключи `nodes/edges/layers/ready/waiting/cycles` перечислены
     как «есть у JSON», фактически они лежат внутри `teams[]` (у команды).
     Форма принята C2 и покрыта тестами; это формулировка SPEC, не дефект кода.
  2. `--board-status blocked,review` вручную не прогонялся (в фикстуре не было
     таких статусов) — покрыт unit-тестами `board-graph.test.ts`
     («shows hidden dependencies…», «removes hidden nodes and edges…»).
  3. Live smoke и живой `--team-run` не запускались — `not required` по C9
     (платные прогоны вне scope).

---

## 6. Итог

- Все команды C9 выполнены: typecheck 0, `npm test` 825/825 pass,
  `git diff --check` 0, дерево чистое на `2190bda`.
- Все acceptance-пункты SPEC §9 подтверждены executed-командами или
  targeted-тестами (см. §3); непроверенных acceptance-пунктов нет.
- `[Critical]`/`[Major]` отсутствуют → **C9 закрывает phase 1**.
- Defect class: **none**.
