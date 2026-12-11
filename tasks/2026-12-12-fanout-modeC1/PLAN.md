# PLAN: fan-out режим C1 — adapter «план → доска»

> Task: 2026-12-12-fanout-modeC1
> Status: **active** (2026-12-12, переработка после трёх ревью: contract / integration / cards;
> r2: закрыт [Major] crash-окна — guard `--team-run`, вариант A, карточка C5a)
> Источник требований: [SPEC.md](SPEC.md) (`Status: active — confirmed`,
> решения Q1–Q7 в §10, design brief в §7). Дизайн: [DESIGN-FANOUT.md](DESIGN-FANOUT.md)
> §7 (C1), §8, §9. Образцы механики и структуры: `tasks/2026-12-11-fanout-modeB/PLAN.md`,
> `tasks/2026-12-10-fanout-modeA/PLAN.md`.
> Канон: [src/v2/docs/fanout.md](src/v2/docs/fanout.md),
> [src/v2/docs/board.md](src/v2/docs/board.md), [invariants/fanout.md](invariants/fanout.md),
> [invariants/team.md](invariants/team.md), [SYSTEM_INVARIANTS.md](SYSTEM_INVARIANTS.md),
> [AGENTS.md](AGENTS.md).
> Базовая линия: HEAD `1f195c9`; `SPEC.md` untracked в корне; рабочего `PLAN.md` до этой
> задачи нет.
> Scope: один новый модуль adapter (чистое ядро + оболочка), маленький guard-модуль
> `--team-run` (SPEC §4.8, вариант A), ключ `fanout.implement`,
> необязательное `files[]` в схеме плана, CLI-команда, межпроцессный интерлок через
> существующий project lock и одна preflight-точка в `team.ts`. C2 (шарды), handoff stack→team внутри прогона,
> `flow=stack` mapping, kind-роутинг, auto-revert/bisect, новые агенты/права,
> live/paid прогоны и правка `DESIGN-FANOUT.md` — **не входят** (SPEC §5).

## 0. Что уже есть (ПОДТВЕРЖДЕНО по коду)

- `StackPlanCard` — `src/v2/stack-plan.ts:23-35`; `kind?` необязателен, роут читает
  `kind ?? "exploratory"` (`:33-34`); `MAX_CARDS=8` (`:4`); `dependsOn` ссылается
  только на ранее объявленные карточки (`:96-109`); валидация `kind` (`:130-135`);
  детерминированный рендер (`:165-186`).
- `fanout` парсится с whitelist и `invalid_input` до сессии:
  `src/v2/config.ts:207-383`; `fanout.implement` сейчас неизвестная фаза
  (`FANOUT_KEYS`, `:207`), документация это подтверждает
  (`src/v2/docs/fanout.md:40`).
- Доска: `createTask` (`src/v2/board.ts:511-570`) всегда создаёт `status='backlog'`
  (`:545-560`), deps валидируются same-team тотчас (`:527-538`); `cancel`
  (`:1059-1084`) разрешён из `backlog/claimed/running/review/blocked/awaiting_spec`,
  из `done`/`cancelled` — `invalid_transition`; `assertOwnerIfLive`
  (`:1344-1374`) требует claim-token или lead команды только для
  `claimed`/`running`; `block` (`:989-1030`), `retry` (`:1032-1057`);
  `getTeamByName` (`:432-441`); порядок `priority DESC, created_at ASC` (`:1242`).
- `openBoard` readonly (`:1471-1477`) бросает `BoardError("not_found")` при
  отсутствии `board.db` и ничего не создаёт; writable-open создаёт `.deus` и
  команду `main` (`:1481`, `ensureMainTeam` `:384-395`).
- Ready-предикат один для team-run и графа: `src/v2/board-ready.ts:38-49` —
  allowlist только `backlog` и `claimed` с истёкшим лизом; deps должны быть
  `done`. Это **не слоевой барьер**: задача без пути зависимости становится
  ready, как только готовы её объявленные deps.
- `--team-run` читает доску и передаёт `dependsOn` в ready-предикат
  (`src/v2/team.ts:931-974`); session-промпт собирает `title/goal/doneWhen`
  (`team.ts:884-929`), `goal` включается дословно (`:905`) — marker в тексте
  задачи виден исполнителю.
- `--team-run` берёт project lock до claim/baseline (`team.ts:2893`) и только
  после lock восстанавливает `running` (`recoverRunningTasks`,
  `team.ts:2514-2562`, трогает только `status='running'`); `planTeamTasks`
  валидирует и берёт в план `backlog/claimed/review` (`team.ts:747-779`).
  Поэтому partial-`backlog` после crash adapter'а был бы исполнен как обычный
  набор — это и есть crash-окно SPEC §4.8.
- Ошибки preflight — `TeamError` с кодом (`team.ts:101-107`); CLI печатает
  `error: <code>: …` и exit 1 (`cli.ts:2430-2433`). Кода `partial_set` в коде
  нет — его вводит C5a.
- Симуляция мёртвого владельца лока в тестах — lock с pid завершённого
  `spawnSync` (`team.test.ts:2229-2243`); takeover ставит crash-note
  (`lock.ts:417-421`).
- Межпроцессный project lock существует: `RunKind = "team"|"pipeline"|"swarm"`
  (`src/v2/lock.ts:17`), `acquireProjectLock` (`lock.ts:396-433`, файл
  `.deus/run.lock`, живой pid → `RunBusyError("run_busy")`, stale takeover по
  мёртвому pid); `--team-run` берёт его на весь прогон (`team.ts:2893`),
  pipeline — `cli.ts:1210/2667`, swarm — `swarm.ts:520`.
- `acquireFileLock` (`lock.ts:272`) — generic advisory lock; обязателен
  `createBusyError` (`:77`), takeover возможен только при числовом `pid`
  (`:284-285`); образец owner'а — `card-checkpoint.ts:578`.
- Merge сериализован через `mergeLock` (`team.ts:3029-3036`), но сам merge —
  `git merge --no-ff` (`src/v2/gitflow.ts:244-252`), т.е. **каждый** merge —
  коммит с двумя родителями; «линейный git log без merge-коммитов» неверен.
- Helper'ы `team.test.ts` (`makeRepo:92`, `fakeExecutor:136`, `teamOptions:184`)
  объявлены локально и **не экспортируются**; общего test-helper модуля нет.
- CLI: парсер `src/v2/cli.ts:263+`, help `:174-261`, `--from-plan` резолвится
  `path.resolve(next())` в парсере (`:577-579`), диспетчеризация board-команд до
  `ensureDeusDir` (`:2466-2492`), stray-guard `--team-name` — `:720-729`
  (`--team-name` допустим только с `--team-add`/`--team-run`).
- `invariants/fanout.md:7` (C17) до сих пор перечисляет `fanout.implement` среди
  неизвестных ключей; `.deus/` в `.gitignore:3`.

## 1. Design brief

### 1.1. Состояние набора задач adapter

Состояние вычисляется на входе adapter'а под взятым project lock, до первой
записи в доску. Источники состояния: mapping-файлы
`.deus/fanout/<teamId>/<planHash>.json` и marker-задачи **любого** hash в этой
команде. Это вычисление, а не набор флагов. Строки проверяются сверху вниз,
первое совпадение выигрывает (приоритет — часть контракта).

| # | Состояние | Условие | Действие |
|---|---|---|---|
| 1 | `created` | mapping этого hash существует (независимо от статусов задач и terminal-ности) | отказ `invalid_input` «already created»; доска не трогается |
| 2 | `stale-live` | в любом наборе другого hash (mapping или marker-группа) есть **живая** задача | отказ `invalid_input` с pinned hash, live task ids, числом задач |
| 3 | `recover` | marker-задачи этого hash есть, mapping этого hash нет, все они в `backlog`/`cancelled`, среди задач чужих наборов нет `done` | отменить `backlog`, создать набор заново |
| 4 | `stale-partial` | marker-задачи этого hash есть, mapping нет, любая не в `backlog`/`cancelled` (`claimed`/`running`/`review`/`blocked`/`awaiting_spec`/`done`) | отказ с id и подсказкой: lead/cancel, затем повтор; если среди marker'ов есть `done` — remedy-ветка «cancel из `done` невозможен, тот же hash заперт навсегда, выход — новая команда» |
| 5 | `stale-terminal` | все задачи чужих наборов терминальны, но среди них есть `done` | отказ `stale_set`: `cancel` из `done` невозможен (SPEC §4.4; см. §1.8, расхождение 1) |
| 6 | `superseded` | все задачи чужих наборов `cancelled`, mapping этого hash нет | допустим новый набор с новым hash |
| 7 | `absent` | ни mapping'ов, ни marker-задач любого hash | создать набор |

Live = `backlog`, `claimed`, `running`, `review`, `blocked`, `awaiting_spec`;
терминальны только `done`/`cancelled`. Marker-задачи без mapping
группируются по `planHash16` и рассматриваются как набор (crash до записи
mapping).

Комбинация «чужие `done` + свои `backlog`-marker'ы этого hash» штатными
средствами недостижима (adapter не создаёт набор при живом/терминальном чужом
наборе), но условие строки 3 фиксирует, что такая комбинация падает в строку 5
(`stale_set`), а не в `recover`: приоритет не должен обходить done-блокировку.

Запрещённые состояния непредставимы и проверяются в этом порядке:

- два живых набора на команду → строки 1–4 отказывают до создания;
- задача без распознанного marker'а → не считается набором (обычная задача
  доски; нераспознанный marker неотличим от ручной задачи); если такая задача
  перечислена в mapping, расхождение ловится сверкой §1.4 п.12 как
  `invalid_input`, а не `stale-partial`;
- mapping без pinned hash или с hash ≠ имени файла → `invalid_input` (fail-closed);
- mapping, ссылающийся на несуществующие/чужие задачи → `invalid_input`
  с путём файла;
- задача с `flow!=session` в наборе → `invalid_input` (см. C4).

Тот же hash после `cancel` всех задач **не** даёт re-create (строка 1
приоритетнее строки 6): SPEC §8.5 требует отказа при повторе того же
hash+команды. Это осознанная цена буквы SPEC, отмечена в §1.8.

### 1.2. Инварианты и где проверяются

| Инвариант | Где проверяется |
|---|---|
| `planHash = sha256(точные байты plan.json)` (hex, lower) | `planHashOf` (C3) + CLI-тест C5 |
| marker/mapping всегда несут `cardId` и hash (marker — 16-символьный префикс) | `markerLine`/`parseMarker`/`parseMapping` (C3) + C3/C4 тесты |
| `kind` всегда определён: `card.kind ?? "exploratory"` — один раз в ядре | `resolveCardKind` (C3) + тест «card without kind» в C3/C4 |
| effective deps полны: для **любой** пары карточек без пути зависимости по плану, для которой не доказано непересечение, есть serial-ребро `j→i` (в т.ч. между слоями) | `planBoardLayout` (C3), property-тест C3, cross-layer тест C6 |
| serial-рёбра детерминированы, ацикличны, не дублируются | C3 тест повторного вызова + проверка DAG |
| все задачи `flow=session`, `stackRun=undefined`, `model/assignee` не задаются | C4 board-тест, C6 integration |
| состояние набора вычисляется под project lock; check и create не разделены | C4 (секвенция), C5 конкурентный тест |
| при отказе создания не остаётся живых задач, **кроме остатка, который не удалось отменить** (create→mapping, компенсация best-effort с evidence; остаток запирает набор) | C4 компенсация/recovery тесты |
| partial-набор любого hash (live marker без полного/единственного mapping) не исполняется `--team-run`: отказ `partial_set` до claim | `findPartialPlanSets` + integration-тесты C5a |
| crash-guard не меняет ready-предикат и `--board-graph` (C15): partial виден в графе, но не исполняется | C5a + `board-graph.test.ts` без изменений |
| adapter не запускает сессий, не пишет `run.json`/checkpoint | C5 (нет `run-*` каталогов), C6 |
| `mode != "C1"` → 0 записей в доску и 0 открытий writable-доски | C1 config + C5 CLI-тест |
| `MAX_CARDS=8` наследуется, >8 → `invalid_input` | C2/C5 |
| ready-множество `--board-graph` = `--team-run` (C15) | не меняется: serial-рёбра — обычные `depends_on` |
| adapter исключён с живым team/pipeline/swarm-прогоном | project lock (`run_busy`) + C4/C5 тесты |

### 1.3. Границы и seam

Adapter — один модуль из двух файлов (два уровня, как `board.ts`/`board-ready.ts`):

- **чистое ядро** `src/v2/plan-board-core.ts` (без fs/board/clock, кроме
  `node:crypto` для hash): `planHashOf`, `resolveCardKind`, `filesOverlap`,
  `planBoardLayout`, `buildCardTask`, `markerLine`, `parseMarker`,
  `serializeMapping`, `parseMapping`, типы `PlanBoardCard/Layout/Mapping`;
- **оболочка** `src/v2/plan-board.ts` (fs + Board + lock):
  `checkAdapterState`, `applyPlanToBoard`, `runPlanBoardAdapter` (единственная
  точка входа для CLI: parse → probe → lock → check → create → mapping).

Контракт снаружи: «принятый `plan.json` + имя команды + конфиг → mapping или
отказ с кодом». Внутри — слои, overlap, serial-рёбра, idempotency, hash-пин,
project lock, компенсация. Рядом — отдельный guard-модуль
`src/v2/plan-board-guard.ts` (C5a) с одной точкой вызова в `--team-run`;
`board.ts`, `board-ready.ts`, `stack.ts` **не меняются**. Правки вне adapter'а:
(1) `RunKind` в `src/v2/lock.ts:17` → `"fanout"` (метка владельца `run.lock`, не
run kind: adapter не пишет run-артефактов); (2) одна preflight-точка в
`src/v2/team.ts` после lock/recovery, до claim — crash-guard SPEC §4.8. Обе
правки не меняют ни готовность задач, ни run kind. Альтернатива — отдельный
`adapter.lock` — отклонена: живое окно закрывает project lock, crash-окно —
guard (см. §1.5, §1.9).

Mapping-файл — evidence, не второй источник статусов: статусы в нём не
кэшируются, при чтении сверяются с доской.

### 1.4. Решения PLAN (там, где SPEC оставляет выбор)

1. **Где mapping** — `.deus/fanout/<teamId>/<planHash>.json` (tmp + `linkSync`
   + unlink: атомарно и **без перезаписи** существующего файла; `EEXIST` —
   отказ). Ключ — `teamId`, не имя. `.deus` уже gitignored (`.gitignore:3`).
2. **Hash** — SHA-256 **точных байтов** поданного `plan.json`; adapter не
   доказывает `plan_review: pass` (ответственность оператора, выбор файла).
3. **Сериализация (закрывает кросс-слоевую гонку)** — не «рёбра внутри слоя»,
   а **полный** предикат: для каждой пары `i<j` в порядке плана, если между
   карточками нет пути зависимости (ни `i→…→j`, ни `j→…→i`) и
   `filesOverlap(files_i, files_j)`, добавляется ребро `j→i`. Внутри слоя это
   даёт прежнее поведение, между слоями — закрывает пару «слой0 A и слой1 B,
   зависящий от другого корня». Добавление ребра не создаёт цикла: путь
   `i→…→j` означал бы зависимость `j` от `i`, а такие пары исключены.
4. **Overlap** — литеральные относительные пути, сравнение по сегментам:
   равенство или предок/потомок (`src/v2` ∩ `src/v2/a.ts`). Нормализация C2
   отбрасывает `.`-сегменты, поэтому `src/./a.ts` ≡ `src/a.ts`. Glob/
   абсолютные/`..`/пустые — ошибка плана в парсере: «не доказано
   непересечение» = serial.
5. **Межатомарность набора** — sequence под project lock: `check` и `create`
   не разделены другим процессом (team-run/pipeline/swarm/adapter). Внутри
   создания: задачи по одной → mapping последним. Ошибка → компенсация
   best-effort: `cancel` всех созданных `backlog`-задач актором `fanout-adapter`,
   ошибки отмены не прерывают компенсацию, а попадают в сообщение и stderr;
   mapping не пишется. Crash до mapping → `recover` (строка 3) или отказ
   (строка 4). Формулировка «ноль задач» уточняется: **ноль живых задач**;
   остаток, который не удалось отменить, — marker-задачи и запирает следующий
   запуск до recovery/явного cancel (evidence, не тишина).
6. **Порядок задач** — `priority = cards.length - index`, детерминированный
   tie-break ready-сортировки.
7. **Одна команда** — adapter не создаёт команду: read-only probe →
   `not_found` с подсказкой `--team-add`.
8. **`maxParallel`** — валидируется (1..8) и попадает в mapping как снимок
   намерения; пул исполнения остаётся `--team-parallel`. В доках это сказано
   явно (C8), чтобы не читалось как «конфиг управляет параллелью».
9. **CLI** — `--board-from-plan <plan.json>` + существующий `--team-name`
   (SPEC §4.3 пишет `--team`; в CLI такого флага нет, селектор везде
   `--team-name`, `cli.ts:529`). Путь плана резолвится в парсере
   `path.resolve(next())`, как `--from-plan` (`cli.ts:577-579`), т.е. от
   `process.cwd()`, а не от `--cwd`.
10. **Межпроцессный интерлок** — adapter на время всего создания берёт
    **существующий** project lock: `acquireProjectLock(projectDir, runId,
    "fanout")` (runId = `fanout-<pid>-<ts36>`; у `acquireProjectLock` три
    параметра, поведение по умолчанию — без ожидания). Живой team-run
    (`team.ts:2893`), pipeline (`cli.ts:1210/2667`) или swarm (`swarm.ts:520`)
    → `RunBusyError` → отказ `run_busy` ещё до открытия writable-доски.
    Обратное тоже верно: прогон не стартует, пока adapter держит lock.
    Отдельный `adapter.lock` не вводится.
11. **`kind`** — `resolveCardKind(card) = card.kind ?? "exploratory"`
    (существующая семантика `stack-plan.ts:33-34`), вызывается один раз в
    ядре; в marker, mapping и текст задачи попадает уже разрешённое значение.
12. **Чтение mapping строго** — `parseMapping` проверяет: `version===1`,
    `teamId`, `planHash` (совпадает с именем файла), непустой `tasks`, каждый
    `taskId` формата `bt-*`, `cardId` непуст. Оболочка сверяет каждый taskId с
    доской: задача существует, `teamId` тот же, `flow==="session"`, marker
    карточки и hash-префикс совпадают. Любое расхождение → `invalid_input` с
    путём и полем. Перечисляются только `^[0-9a-f]{64}\.json$`; `*.tmp`
    игнорируются (остатки crash).
13. **`superseded` — строго по букве SPEC**: только когда все задачи чужих
    наборов `cancelled`. Набор, дошедший до `done`, новый hash не пропускает
    (отказ `stale_set` с объяснением). См. §1.8 — требуется правка SPEC.
14. **Актор** — `ADAPTER_ACTOR = "fanout-adapter"` для `createTask`/`cancel`/
    `block`; lead команды в компенсации не используется (adapter не должен
    действовать от чужого имени). Если задачу успели заклеймить, adapter
    фиксирует `not_owner` в evidence и не эскалирует права.
15. **Crash-guard `--team-run`** — отдельный модуль `plan-board-guard.ts`
    (чистая `findPartialPlanSets` + оболочка `detectPartialPlanSet`), одна точка
    вызова в `team.ts` после lock/recovery и до baseline/claim; отказ
    `TeamError("partial_set")` → CLI exit 1. Ready-предикат и `--board-graph` не
    меняются. Листинг и строгий parse mapping'ов — один, через
    `readTeamMappings` (C4), чтобы правило §1.4 п.12 не двоилось. Детали — §1.9.

### 1.5. Альтернативы, отклонённые в этой задаче

- **Отдельный `adapter.lock` (вариант первого ревью)** — сериализует только
  adapter'ов; `--team-run` его не видит, поэтому partial-набор остаётся
  видимым раннеру. Отклонено: живое окно закрывает project lock, crash-окно —
  отдельный guard `--team-run` (C5a, §1.9); одного lock'а для crash-окна мало.
- **Staging через `block()` (карантин созданных задач)** — исключил бы
  видимость живого partial-набора, но project lock закрывает только окно
  «adapter жив»: после crash pid мёртв, lock освобождён, а `backlog`-остаток
  снова ready. Эту половину закрывает guard `--team-run`, поэтому staging не
  нужен: новые статусы/события `task/blocked` на задачу дороже одного
  preflight-отказа, а SPEC §4.8 фиксирует именно guard.
- **Только операторское правило «после crash сначала adapter»** — не enforced:
  следующий `--team-run` всё равно исполнит partial-`backlog` (Major r2).
  Отклонено; сообщение guard'а дублирует это правило оператору.
- **Guard в ready-предикате (`board-ready.ts`)** — изменил бы ready-множество и
  `--board-graph`, нарушив C15 parity и SPEC §7 («ready-предикат и граф при этом
  не меняются»). Отклонено: guard — отказ прогона до claim, не готовность задач.
- **Только read-only probe `run.lock` перед созданием** — остаётся окно
  «probe → старт team-run → создание»; lock берётся, а не проверяется.
- **`flow=stack` для карточек** — SPEC Q1.
- **Новые колонки `board_tasks`** — миграция и второй источник правды.
- **Автосоздание команды/доски** — скрытое состояние; `not_found` + `--team-add`.
- **Overlap по diff после запуска** — параллель уже оплачена (SPEC Q2).
- **Update задач при изменении плана** — гонки и дрейф; fail-closed + `cancel`.
- **Новый run kind/шаг team** — adapter бесплатен и не является прогоном.

### 1.6. Бюджет сложности

Adapter в двух файлах (ядро + оболочка), отдельный guard-модуль
`plan-board-guard.ts` (чистая функция + оболочка), один ключ конфига, одно
необязательное поле парсера, одна CLI-команда, одна строка в union `RunKind`,
одна точка вызова в `team.ts`. Новых схем БД, агентов, прав, моделей и
run-артефактов нет. Deletion test: удаляются `plan-board-core.ts`,
`plan-board.ts`, `plan-board-guard.ts`, их тесты, строка `"fanout"` в `RunKind`
и вызов guard'а в `team.ts`; `board.ts`/`board-ready.ts` не растут, `team.ts`
возвращается к прежнему размеру.

### 1.7. Соседние инварианты не ослабляются

- **C12** (stack): adapter живёт после stack, вердиктов не даёт, stack-пути не
  меняются; render плана без `files` байт-в-байт прежний.
- **C15**: ready-предикат и граф не меняются; serial-рёбра — обычный
  `depends_on`, поэтому graph и team-run видят одно множество. Кросс-слоевые
  рёбра честно видны в `--board-graph` как зависимость. Crash-guard C5a —
  отказ прогона до claim, а не изменение готовности: partial виден в графе, но
  не исполняется; ready-множество и parity не меняются.
- **C16**: Board — единственный писатель статусов; external merge/post-merge
  gate не трогаются; hash-guard stack-карточек не затрагивается.
- **C17/C19**: `fanout.review/verify/plan` не меняются; `n=1`/off бит-в-бит;
  живой спектр `fanout.implement` отделён (C17-текст правится в C8).
- **C18**: финальный гейт и exit-коды не меняются; C6 проверяет это
  существующими паттернами.
- **C8** (team-resume): `--team-run --resume` по-прежнему отвергает pipeline
  `run.json`; adapter не создаёт checkpoint'ов.

### 1.8. Расхождения с SPEC (SPEC не правится этой задачей)

1. **`superseded` только `cancelled`.** SPEC §4.4 (строки 85–86) и §7
   (строка 154) разрешают re-create только после явного `cancel`; `cancel` из
   `done` запрещён (`board.ts:1059-1066`). PLAN принимает букву SPEC:
   terminal-набор с `done` запирает новый hash (отказ `stale_set`).
   Осознанное следствие: выполненный набор блокирует переиздание плана.
2. **Имя флага.** SPEC §4.3 (строка 74) — `--team <name>`; в CLI такого флага
   нет, селектор — `--team-name` (`cli.ts:529`, `--team-run`). PLAN реализует
   `--team-name`.
3. **Механизм сериализации.** SPEC §7 (строки 165–169) называет кандидатом
   рёбра «внутри слоя». PLAN расширяет правило на все пары без пути
   зависимости: иначе гарантия §1/§2/§4.2 «нет одновременной записи в один
   файл» не выполняется (ready-предикат не слоевой барьер).
4. **`maxParallel` — снимок, не пул.** SPEC §4.7 называет `maxParallel`
   team-пулом; PLAN валидирует его (1..8) и пишет в mapping как снимок
   намерения, а исполнение идёт с `--team-parallel` (`team.ts:93,2837-2840`),
   чтобы не смешивать два пула. C8 документирует это явно.

### 1.9. Crash-guard `--team-run` (SPEC §4.8, вариант A)

**Проблема.** Project lock исключает adapter ↔ team-run только пока жив pid
владельца. После SIGKILL/питания lock освобождается (takeover мёртвого pid), а
marker-задачи частичного набора остаются `backlog` и ready
(`board-ready.ts:43-45`; `planTeamTasks` их берёт, `team.ts:747-779`). Без guard
следующий `--team-run` исполняет префикс плана (платные сессии и merge'и), а
повтор adapter'а упирается в `stale-partial`/`stale_set` — необратимая
блокировка команды по этой задаче.

**Решение (A).** `--team-run` сам отказывает fail-closed **до claim**, если
видит partial-набор любого hash своей команды. Lock остаётся, но после crash он
guard не заменяет.

**Partial-набор (определение).**
- marker-задача — `flow=session`, у которой `parseMarker` (C3) распознал первую
  строку `goal`; группа — marker-задачи одной команды с одним `planHash16`.
- группа **закрыта**, если все её задачи в `done`/`cancelled`: guard её
  игнорирует. Иначе superseded и явный `cancel` после crash-cancel запирали бы
  команду навсегда (adapter в этом состоянии делает `recover`/допускает новый
  набор — §1.1 строки 3/6).
- **Сравнение с mapping — по marker-задачам группы без `cancelled`** (`done` +
  live). Отменённые члены не входят в множество: adapter-recovery сначала
  отменяет `backlog`-маркеры старого набора, затем создаёт новый набор того же
  hash16 и пишет mapping только с taskId нового набора; если считать
  `cancelled`, полный восстановленный набор блокировался бы навсегда, и
  recovery-путь §1.9 не замыкался бы. `done` входит: прерванный полный набор
  (часть `done`, часть `backlog`, mapping полон по всем не-cancelled) — валиден.
- **Cancel-семантика запинена:** оператор отменил одну задачу полного набора →
  её taskId остаётся в mapping, а из группы исключается → несовпадение →
  fail-closed `incomplete_mapping`; выход — отменить остальные (группа
  закрывается) либо новый набор после смены плана; молчаливого прощения
  отменённой задачи нет.
- группа **partial**, если в ней есть хотя бы одна живая задача (`backlog`,
  `claimed`, `running`, `review`, `blocked`, `awaiting_spec`) и:
  - mapping с `planHash`, начинающимся на hash16, отсутствует; или
  - mapping есть, но множество `taskId` mapping ≠ множеству marker-задач
    группы **кроме `cancelled`** (набор неполон в любую сторону); или
  - mapping этого hash битый, либо mapping'ов с этим префиксом >1
    (неоднозначный префикс — fail-closed).
- битые mapping'ы, не совпавшие ни с одной живой группой, guard не блокируют:
  это забота adapter'а (C4), а не повод запереть прогон навсегда.

**Точка.** В `runCodingTeam` после `acquireProjectLock` (`team.ts:2893`) и
recovery-блока (`team.ts:2906-2942`), **до** `worktreeStatus`, baseline и
первого claim: lock доказывает, что живого adapter'а нет; recovery сначала
закрывает `running`; затем guard. Отказ — `TeamError("partial_set", …)`, CLI
печатает `error: partial_set: …`, exit 1 (`cli.ts:2430-2433`). Guard действует
и при `--resume`: resume не является основанием исполнять partial-набор.

**Сообщение** называет hash16, task ids, причину и первое действие —
`run --board-from-plan <plan.json> --team-name <name>` (recovery; adapter сам
сделает `recover` или `stale-partial`). Вторая ветка — когда `fanout.implement`
выключен (`mode != "C1"`): adapter сам откажет `invalid_input`, поэтому
сообщение называет выход «включите `fanout.implement.mode="C1"` и запустите
adapter **или** отмените marker-задачи набора (`--board-task cancel`), чтобы
закрыть группу». Для marker'а в `done` — remedy-ветка: «cancel из `done`
невозможен, тот же hash заперт, новый hash блокируется терминальным набором,
выход — новая команда» (§1.1 строка 4). Ни auto-cancel, ни auto-repair guard не
делает.

**Seam.** Новый модуль `src/v2/plan-board-guard.ts`: чистая
`findPartialPlanSets(tasks, mappings: TeamMappingsRead)` — второй параметр
несёт и `mappings`, и `problems` с `hash64` (тип C4), поэтому reason
`invalid_mapping` детерминирован; плюс оболочка
`detectPartialPlanSet(board, {projectDir, teamId})` с вердиктом
`{ok:true} | {ok:false, findings, message}`. `team.ts` меняется одной точкой:
import, вызов, `throw`. `board.ts`, `board-ready.ts`, `stack.ts` не меняются.
Листинг и строгий parse mapping'ов — через `readTeamMappings` (C4), второго
парсера нет. Кода `partial_set` до этой задачи нет.

**Что не меняется.** Ready-предикат, `--board-graph`, `planTeamTasks`, C15
parity, C16, C18. Guard — отказ прогона, не изменение готовности: partial
по-прежнему виден в графе (диагностика), но исполнять его нельзя. Отклонённые
альтернативы — §1.5.

**Инварианты и evidence.** Partial-набор не исполняется; отказ детерминирован;
сравнение с mapping исключает `cancelled`, поэтому повторный adapter снимает
guard и после recovery с отменёнными предшественниками того же hash16
(recovery-путь замкнут), а прерванный полный набор (`done`+`backlog`, mapping
полон) не запирается. Проверки — C5a (unit-вердикты, включая оба equality-кейса,
+ `runCodingTeam` на temp-доске: 0 вызовов executor, статусы неизменны,
stale-lock takeover не маскирует, adapter-recovery снимает guard).

## 2. Порядок работ и зависимости

```text
C1 config ─────────────┐
C2 files[] ──► C3 core ┴──► C4 shell(lock/state) ──► C5 CLI ──► C5a crash-guard(team)
                                                              │
C5a ──► C6 run ──► C7 metric ──► C8 docs ──► C9 final gate
```

- Карточки выполняются **строго последовательно**; параллельных писателей в
  дереве нет.
- Каждая карточка заканчивается зелёным `npm run typecheck` и своими тестами.
- C2 нужен C3, C1/C3 — C4, C4 — C5, C5 — C5a, C5a — C6, C6 — C7; C5 также
  опирается на C2 (парсер плана с `files[]`); C5a опирается на C3/C4
  (`parseMarker`, `readTeamMappings`). C8 — только после C1–C7 и C5a.
- C5a — единственная карточка, меняющая `team.ts` (одна preflight-точка).
- C6/C7 — проверочные карточки: prod-код не меняют. Дефект, вскрытый тестом,
  возвращается владельцу C3/C4/C5a отдельной правкой, а не «подкручивается» в
  тесте.
- Точки коммита — только по явной команде пользователя. План коммитов не делает.

## 3. Карточки

### C1. `fanout.implement` — конфиг и строгая валидация

**Type:** mechanical
**Files:** `src/v2/config.ts`, `src/__tests__/v2/config.test.ts`

**Зачем.** SPEC §4.7/§8.1: сейчас `fanout.implement` — неизвестная фаза
(`config.ts:207`), а без типизированного opt-in adapter либо станет тихим no-op,
либо упадёт в середине. Это точка входа C1.

**Что.**
- `FanoutImplementSettings { mode: "off" | "C1"; maxParallel: number }`;
  `FanoutSettings.implement?: FanoutImplementSettings`.
- Блока нет → `implement` отсутствует (существующий `deepEqual` для `fanout: {}`
  не меняется).
- Блок есть:
  - `mode` отсутствует → `"off"`; допустимы только `"off"`/`"C1"`;
  - `maxParallel` отсутствует → `3`; целое `1..8`; вне диапазона, дробное,
    строка, `null` — ошибка;
  - неизвестный ключ (`select`, `n`, …) — ошибка.
- Ошибки — существующий `FanoutInputError("invalid_input")` до любой сессии/записи.
- `fanout.review`/`verify`/`plan` не меняются; комбинация `implement` с ними
  разрешена.

**Как.**
1. Добавить интерфейс рядом с `FanoutPlanSettings` (`config.ts:28-40`).
2. Написать `parseFanoutImplement(file, value)` по образцу `parseFanoutPlan`
   (`:335-364`): whitelist `["mode","maxParallel"]` → mode → целое 1..8.
3. В `FANOUT_KEYS` (`:207`) добавить `"implement"`; в `parseFanout` вернуть
   `...(value.implement !== undefined ? { implement: parseFanoutImplement(...) } : {})`.
4. В `config.test.ts`:
   - «parses implement fan-out settings and applies defaults»:
     `{implement:{}}` → `{mode:"off",maxParallel:3}`;
     `{implement:{mode:"C1",maxParallel:5}}` → как задано;
     `{implement:{mode:"C1"}}` → `maxParallel:3`;
     `fanout:{}` → `implement` отсутствует (старый deepEqual зелёный);
   - «rejects invalid implement fan-out settings»:
     `mode:"C2"/"on"/1`, `maxParallel:0/9/1.5/"3"/null`, `{foo:1}`,
     `implement:"C1"`;
   - обновить тест «rejects unknown fan-out keys and phases»: убрать
     `implement` из отклоняемых, оставить `fanout.review.n` и др.

**Зависимости/деградация.** Зависимостей нет. `mode != "C1"` = прежнее
поведение; ошибка конфига — fail-closed до записи в доску. Миграции нет.

**Как проверить.**
- `node --import tsx --test src/__tests__/v2/config.test.ts` → все тесты зелёные,
  включая новые позитивы/негативы.
- `npm run typecheck` → 0 ошибок.

**Откат.** `git checkout -- src/v2/config.ts src/__tests__/v2/config.test.ts`.

---

### C2. `files[]` — необязательная декларация файлов в плане

**Type:** mechanical
**Files:** `src/v2/stack-plan.ts`, `src/v2/stack.ts`,
`src/__tests__/v2/stack-plan.test.ts`, `src/__tests__/v2/stack.test.ts`

**Зачем.** SPEC §4.2/§8.4: параллель в плане разрешена только при
доказанном непересечении, а доказательства в схеме плана нет. Без `files[]`
adapter всегда serial; поле должно доехать и до промпта планера, иначе его никто
не заполнит.

**Что.**
- `StackPlanCard.files?: string[]` — необязательное.
- Валидация (новый хелпер `parseCardFiles` в `stack-plan.ts`):
  - не массив, длина `0` или `>20` — ошибка;
  - элемент — строка `1..200` без `\r\n`;
  - нормализация: `\` → `/`, убрать ведущие `./`, схлопнуть `//`,
    **отбросить сегменты `.`** (`src/./a.ts` → `src/a.ts`);
  - запрещены: абсолютный путь (`/...`, `C:`), сегмент `..`, glob-символы
    `* ? [ ] { }`, завершающий `/`, пустая строка;
  - дубликаты после нормализации — ошибка.
- `renderStackPlanMarkdown`: строка `- Файлы: \`a\`, \`b\`` только когда поле
  задано. План без `files` рендерится **байт-в-байт как раньше** (hash-guard
  существующих stack-прогонов и C12).
- `buildStackPlannerPrompt` (`stack.ts:702-790`): в формат ответа добавить
  необязательный `"files":["..."]` и одно правило: «files — только литеральные
  относительные пути, без glob; укажи, если файлы карточки известны заранее;
  поле необязательное».

**Как.**
1. Расширить `StackPlanCard` и валидатор (`stack-plan.ts:111-137`).
2. Обновить `renderStackPlanMarkdown` (`:165-186`).
3. Дополнить промпт и формат ответа (`stack.ts:702-790`).
4. Тесты в `stack-plan.test.ts`:
   - «parses optional files and normalizes paths»: отсутствие → `undefined`;
     `["./src/a.ts","src\\\\b.ts","src/./c.ts"]` →
     `["src/a.ts","src/b.ts","src/c.ts"]`; legacy-план без поля валиден;
   - «rejects malformed files declarations»: не-массив, `[]`, пустая строка,
     перевод строки, `/abs`, `../x`, `src/*.ts`, `src/`, `src/a.ts` ×2, 21
     элемент, 201 символ;
   - «renders files only when declared»: строка ровно одна, порядок сохранён;
     рендер плана без `files` равен прежнему (фикстура из теста «keeps legacy
     plan bytes and hash identical without kind»);
   - в `stack.test.ts` — «planner prompt mentions optional files»: формат
     содержит `"files"`, правило про литеральные пути.
5. Прогнать `stack.test.ts`: существующие проверки промпта/плана не должны
   требовать правок (сравнения относительные, `stack.test.ts:5113-5117`).

**Зависимости/деградация.** Нужен до C3/C4. Поле отсутствует → serial.
Ложная декларация ловится merge/gate (SPEC §9), `files` остаётся audit-снимком
в mapping и тексте задачи.

**Как проверить.**
- `node --import tsx --test src/__tests__/v2/stack-plan.test.ts src/__tests__/v2/stack.test.ts`
  → зелёные, включая legacy-bytes тест.
- `npm run typecheck` → 0.

**Откат.** `git checkout --` четырёх файлов; новых файлов и данных нет.

---

### C3. Чистое ядро `plan-board-core.ts` — слои, полные serial-рёбра, mapping

**Type:** exploratory
**Где:** `src/v2/plan-board-core.ts` (новый),
`src/__tests__/v2/plan-board-core.test.ts` (новый)

**Зачем.** SPEC §7: adapter — глубокий модуль, вся планировочная логика должна
быть проверяема без доски и fs. Здесь закрывается кросс-слоевая гонка
(`planBoardLayout`) и нормализация `kind`, на которых держатся C4–C6.

**Что (контракт модуля).**
```ts
export interface PlanBoardCard {
  cardId: string; index: number; layer: number;
  kind: StackPlanKind;            // resolveCardKind: card.kind ?? "exploratory"
  files?: string[];
  dependsOn: string[];            // плановые (cardId)
  serialDependsOn: string[];      // synthetic-рёбра: пары без пути зависимости
  effectiveDependsOn: string[];   // plan deps + serial, стабильный порядок
}
export interface PlanBoardLayout {
  planGoal: string; layers: number; cards: PlanBoardCard[]; // порядок = план
}
export interface PlanBoardTaskRef {
  cardId: string; taskId: string; title: string; kind: StackPlanKind;
  files?: string[]; layer: number;
  dependsOn: string[]; serialDependsOn: string[];
}
export interface PlanBoardMapping {
  version: 1; team: string; teamId: string; planFile: string;
  planHash: string; planGoal: string; createdAt: string;
  maxParallel: number; tasks: PlanBoardTaskRef[];
}
export type ParseMappingResult =
  | { ok: true; mapping: PlanBoardMapping }
  | { ok: false; reason: string };

export function planHashOf(bytes: Buffer): string;
export function resolveCardKind(card: StackPlanCard): StackPlanKind;
export function filesOverlap(left?: string[], right?: string[]): boolean;
export function planBoardLayout(plan: StackPlan): PlanBoardLayout;
export function buildCardTask(card: PlanBoardCard, plan: StackPlan,
  planHash: string): { title: string; goal: string; doneWhen: string; priority: number };
export function markerLine(card: PlanBoardCard, planHash: string): string;
export function parseMarker(goal: string): { cardId: string; planHash16: string } | undefined;
export function serializeMapping(mapping: PlanBoardMapping): string;
export function parseMapping(text: string, expected: {
  teamId: string; planHash: string; planFile: string;
}): ParseMappingResult;
```
- `layer(card) = 0` без deps, иначе `1 + max(layer(dep))`; deps всегда раньше
  (парсер плана это гарантирует). `layers = max(layer)+1`.
- `filesOverlap`: `undefined` у любой стороны → `true` (не доказано); иначе
  сравнение по сегментам — равенство или предок/потомок.
- `serialDependsOn` (полное правило, до пересчёта слоёв):
  для `i<j` в порядке плана, если `j` **не** достижима из `i` и `i` не
  достижима из `j` по плановым deps и `filesOverlap(card_i.files,
  card_j.files)`, добавить `j→i`. Порядок рёбер: по `j`, затем по `i`;
  дубликатов нет; цикл невозможен (доказательство в §1.4 п.3), но тест
  проверяет DAG явно.
- `effectiveDependsOn` = плановые deps в порядке плана, затем serial-рёбра в
  порядке плана; без повторов.
- `buildCardTask`: `priority` убывает с индексом; `title = card.title`;
  `doneWhen = card.checks.join(" | ")`; `goal` начинается ровно с
  `markerLine` вида `[fanout-c1 card=<id> plan=<hash16> kind=<kind> layer=<n>]`,
  затем `What`, `How: 1..N`, `Checks: - …`, `Files: … | not declared`,
  `Kind: <kind>`, `Plan deps: …`, `Degradation: …`, `Rollback: …`.
- `parseMarker` — строгий regex только по первой строке; hash16 = 16 hex.
- `parseMapping` — проверки §1.4 п.12 (структура и согласованность полей);
  board-сверка делается в оболочке.
- Модуль импортирует только типы/функции `stack-plan.ts` и `node:crypto`;
  никаких fs/Board/времени.

**Как.**
1. Создать модуль по образцу чистых `plan-fanout.ts`/`board-ready.ts`.
2. Тесты:
   - «computes layers from earlier-only dependsOn»: A,B → 0, C→{A,B} → 1;
   - «treats undeclared or overlapping files as serial within a layer»:
     точное совпадение, предок `src/v2` vs `src/v2/a.ts`, `undefined` с одной
     стороны;
   - «serializes unordered overlapping pairs across layers»: слой0 `P:[p]`,
     `A:[a]`; слой1 `B dependsOn P, files:[a]` → ребро `B→A`;
   - «keeps disjoint unordered pairs parallel»: `src/a.ts` vs `src/b.ts`;
   - «never adds edges between ordered pairs»: `dependsOn` прямая и
     транзитивная;
   - «layout is acyclic, deterministic and duplicate-free»: повторный вызов
     байт-в-байт равен; topo-sort проходит; нет self-edge;
   - «normalizes missing kind to exploratory»: карточка без `kind` → marker
     `kind=exploratory`, mapping `kind:"exploratory"`, round-trip
     `parseMarker`;
   - «builds a deterministic task snapshot with marker, kind and files»:
     `kind/files/checks` в тексте, priority убывает, два вызова равны;
   - «serializes mapping deterministically and hashes exact bytes»:
     `planHashOf(Buffer.from(x))` = sha256, mapping round-trip;
   - «rejects malformed or mismatched mapping»: version≠1, пустой `tasks`,
     hash ≠ имени, чужой teamId, taskId без `bt-`.
3. Крайние случаи: одна карточка; слой без деклараций; все `files` заданы и
   непересекаются; карточка с deps без `files`.

**Зависимости/деградация.** Зависит от C2. Runtime-эффекта нет до C4. Ошибка
`filesOverlap` в сторону `true` даёт serial — безопасно; в сторону `false` —
ловится merge/gate, поэтому тесты на предок/потомок и cross-layer обязательны.

**Как проверить.**
- `node --import tsx --test src/__tests__/v2/plan-board-core.test.ts` → зелёные.
- `npm run typecheck` → 0.

**Откат.** `rm -f src/v2/plan-board-core.ts src/__tests__/v2/plan-board-core.test.ts`
(untracked до коммита).

---

### C4. Оболочка `plan-board.ts` — project lock, состояние набора, создание, компенсация

**Type:** exploratory
**Где:** `src/v2/plan-board.ts` (новый), `src/v2/lock.ts` (одна строка union),
`src/__tests__/v2/plan-board.test.ts` (новый)

**Зачем.** SPEC §4.3/§4.4/§7/§8: нужен рабочий переход «принятый план + команда
→ задачи + mapping» с fail-closed при повторе/дрейфе, без гонки двух adapter'ов
и без видимости частичного набора живому team-run. Это главный риск задачи.

**Что.** Единственная точка входа; CLI (C5) вызывает только её.

```ts
export type PlanBoardErrorCode =
  | "invalid_input" | "not_found" | "stale_set" | "run_busy";
export class PlanBoardError extends Error { readonly code: PlanBoardErrorCode; }
export const ADAPTER_ACTOR = "fanout-adapter";

export interface AdapterState {
  action: "create" | "recover";
  team: Team;
  cancelTaskIds: string[];     // marker-backlog этого hash
}
export function checkAdapterState(board: Board, input: {
  projectDir: string; teamId: string; planHash: string; planFile: string;
}): AdapterState;              // вызывается только под project lock

// Один листинг и строгий parse mapping'ов: используется adapter'ом (ниже) и
// crash-guard'ом (C5a); второго парсера нет.
export interface TeamMappingsRead {
  mappings: PlanBoardMapping[];
  problems: { file: string; hash64: string; reason: string }[];
}
export function readTeamMappings(projectDir: string, teamId: string): TeamMappingsRead;

export function applyPlanToBoard(board: Board, input: {
  projectDir: string; team: Team; planFile: string; plan: StackPlan;
  planHash: string; maxParallel: number; actor: string;
  action: "create" | "recover"; cancelTaskIds: string[];
}): { mapping: PlanBoardMapping; lines: string[] };

export function runPlanBoardAdapter(input: {
  projectDir: string; teamName: string; planFile: string; maxParallel: number;
  // инъекция для тестов:
  openBoard?: typeof openBoard; acquireLock?: typeof acquireProjectLock;
}): { mapping: PlanBoardMapping; lines: string[] };
```

Секвенция `runPlanBoardAdapter` (закрывает TOCTOU; порядок — контракт):

1. читать байты `planFile`, `planHashOf`, `parseStackPlan`; ошибки →
   `invalid_input`, до `.deus`/доски ничего не создано;
2. read-only `openBoard(projectDir,{readonly:true})` → `getTeamByName`; нет
   board.db/команды → `not_found` с подсказкой `--team-add`; хэндл закрыть в
   `finally` до writable-open;
3. `acquireProjectLock(projectDir, "fanout-<pid>-<ts36>", "fanout")`;
   `RunBusyError` → `PlanBoardError("run_busy")` с owner'ом в сообщении;
4. writable `openBoard` → `checkAdapterState` (таблица §1.1, полный скан
   mapping-файлов и marker-задач **любого** hash);
5. `applyPlanToBoard`: при `recover` сначала `cancel` backlog-marker'ов, затем
   создание задач в порядке плана (`flow:"session"`, `dependsOn` = taskId
   плановых + serial deps, поля из `buildCardTask`, без
   `assignee`/`model`/`workspace`/`stackRun`);
6. mapping пишется **последним**, атомарно и без перезаписи: tmp → `linkSync`
   (target) → unlink tmp; `EEXIST` → `invalid_input`;
7. stdout-строки: `plan: <hash>`, `team: <name> (<teamId>)`, `mapping:`,
   далее `  <cardId> -> <taskId> layer=<n> kind=<k> files=<n> depends_on=<ids|->`;
8. `finally`: close board, release project lock (в этом порядке).

`checkAdapterState` детали:
- перечисление и parse mapping'ов — ровно в `readTeamMappings`: только
  `^[0-9a-f]{64}\.json$` в `.deus/fanout/<teamId>/`; `*.tmp` игнорируются;
  битый/несогласованный mapping попадает в `problems` с путём и hash64, и
  `checkAdapterState` на любом `problems` → `invalid_input` (fail-closed; выход —
  удалить/починить файл после разбора, сообщение это называет);
- marker-задачи: `board.list({teamId})` без limit, `parseMarker` по goal;
  группировка по hash16; сверка `flow==="session"`;
- `recover` только если все marker-задачи этого hash в `backlog`/`cancelled`
  и среди задач чужих наборов нет `done`; иначе `stale-partial` с id и
  подсказкой (lead/cancel). Если среди marker'ов есть `done` — remedy-ветка:
  тот же hash не пересоздать (`cancel` из `done` невозможен), новый hash
  блокируется строкой 5, выход — новая команда (`--team-add`), сообщение это
  называет;
- `stale-live`/`stale-terminal` — по §1.1; сообщение содержит pinned hash,
  live/done ids и новый hash.

Компенсация при ошибке создания/mapping (best-effort):
- отменить все уже созданные задачи актором `ADAPTER_ACTOR`;
- ошибку отмены (`not_owner` и т.п.) записать в список, продолжить отмену
  остальных, затем бросить `PlanBoardError` с created/cancelled/failed ids;
- mapping не писать; задача-остаток остаётся marker'ом и запирает следующий
  запуск до recovery (строка 3) или cancel (строка 4) — это evidence, а не
  тишина.

`src/v2/lock.ts`: `RunKind = "team" | "pipeline" | "swarm" | "fanout"` — одна
строка, метка владельца `run.lock`; run-артефактов adapter не пишет.

**Как.**
1. Реализовать оболочку поверх C3 и Board API (`createTask:511`,
   `cancel:1059`, `list:1242`); `acquireProjectLock` из `lock.ts`.
2. Тесты на temp-каталог + реальная доска (`openBoard`, temp git не нужен):
   - «creates one session task per card with pinned depends_on and mapping»:
     fixture A,B слой0 disjoint, C слой1 ← A,B; mapping-файл, `planHash`,
     `kind`, `files`, слои; все `flow=session`, `stackRun` пуст; stdout-строки;
   - «refuses a second run with the same hash without touching tasks»: count и
     статусы до/после равны;
   - «refuses a changed plan while old tasks are live»: старый набор
     `backlog`/`running`, новый hash → отказ, статусы не меняются, pinned hash
     в сообщении;
   - «refuses a foreign partial set left by a crash»: marker-задачи чужого
     hash без mapping, `backlog` → отказ `stale-live`, 0 новых задач (ключевой
     кейс §1.1 строка 2);
   - «refuses a foreign done set and explains the SPEC constraint»: чужой
     набор `done` → `stale_set`, 0 новых задач;
   - «allows a new hash after the old set is cancelled»: старый набор
     `cancelled` → новый создан;
   - «same hash is refused even after all tasks are cancelled»;
   - «recovers marker tasks left by the same-hash crash»: backlog → отменены и
     созданы заново; одна `running` → отказ;
   - «names the new-team remedy when a same-hash marker is done»: marker `done`
     этого hash → `stale-partial`/`stale_set` с подсказкой «новая команда»,
     0 новых задач;
   - «compensates a failed creation with zero live tasks»: инъекция Board,
     падающая на 3-й `createTask` → первые две `cancelled`, mapping нет,
     ошибка содержит оба id; отдельный кейс — один `cancel` падает, остальные
     отменяются, failed id в сообщении;
   - «refuses while a live project lock exists»: взять project lock в тесте →
     `run_busy`, 0 задач;
   - «refuses a corrupt or mismatched mapping»: битый JSON, чужой `teamId`,
     hash ≠ имени, пустой `tasks`, taskId не из доски → отказ с путём;
   - «never overwrites an existing mapping»: файл уже есть → `EEXIST`-отказ,
     содержимое не изменилось;
   - «missing or closed team is refused without creating it»: нет команды →
     `not_found`; `done`-команда → `invalid_input`; `listTeams` не вырос;
     board.db отсутствует → `not_found`, `.deus/fanout` не создан.
3. Не менять `board.ts`/`team.ts` в этой карточке (crash-guard в `team.ts` —
   отдельная C5a); если API не хватает — остановиться и вернуть вопрос.

**Зависимости/деградация.** Зависит от C1 (`maxParallel`), C3. Board недоступен
→ `not_found` без записи; ошибка на любой задаче → компенсация best-effort,
mapping нет; повтор безопасен (refusal/recover); crash-остаток после
освобождения lock'а ловит guard C5a, затем adapter-recovery. `readTeamMappings` —
единственный листинг/parse mapping'ов, его же использует C5a; контракт меняется
только здесь. `run_busy` — штатный отказ, не деградация.

**Как проверить.**
- `node --import tsx --test src/__tests__/v2/plan-board.test.ts` → все кейсы
  выше зелёные.
- `node --import tsx --test src/__tests__/v2/board.test.ts src/__tests__/v2/board-graph.test.ts src/__tests__/v2/lock.test.ts`
  → без изменений ожиданий.
- `npm run typecheck` → 0.

**Откат.** `rm -f src/v2/plan-board.ts src/__tests__/v2/plan-board.test.ts`;
`git checkout -- src/v2/lock.ts`. Ядро C3 (`plan-board-core.ts`) не трогается —
откат C4 не сносит C3.

---

### C5. CLI `--board-from-plan` — команда, exit-коды, stdout mapping

**Type:** mechanical
**Files:** `src/v2/cli.ts`, `src/__tests__/v2/cli-board-from-plan.test.ts` (новый)
**Статус:** выполнен (2026-12-12): 8/8 новых тестов, 124/124 регрессий
(cli-board + cli-team), `npm run typecheck` → 0.

**Зачем.** SPEC Q3/§8.2: adapter — явная CLI-команда, а не auto-handoff. Нужны
проверяемые exit-коды и наблюдаемый mapping. Вся работа с lock/состоянием уже в
C4; здесь — только флаги, валидация и печать.

**Что.**
- Новые опции: `boardFromPlan?: string`; парсинг
  `case "--board-from-plan": options.boardFromPlan = path.resolve(next())`
  (как `--from-plan`, `cli.ts:577-579`); help-строка.
- Валидация комбинаций (рядом с `:690-800`): требуется `--team-name`; запрещено
  с `--team-run`, `--team-add`, `--board-task`, `--board`, `--board-graph`,
  `--resume`, `--from-plan`, явным `--pipeline` (`pipelineExplicit`), `--smoke`,
  позиционной задачей. `config.pipeline` сам по себе не мешает.
- **Stray-guard**: в правиле `cli.ts:720-729` (`--team-name` только с
  `--team-add`/`--team-run`) добавить `&& options.boardFromPlan === undefined`,
  иначе команда с обязательным `--team-name` всегда отклоняется.
- Диспетчеризация **до** `ensureDeusDir` (рядом с `runBoardTask`, `:2479`):
  1. `loadConfig(projectDir)`; `implement?.mode !== "C1"` → `invalid_input`
     («adapter is disabled; set fanout.implement.mode="C1"»), до открытия доски;
  2. `runPlanBoardAdapter({projectDir, teamName, planFile: options.boardFromPlan,
     maxParallel: config.fanout?.implement?.maxParallel ?? 3})` — вся
     последовательность (parse плана, probe, project lock, check, create, mapping)
     внутри C4;
  3. печать `lines` в stdout.
- Exit: успех `0`; любой отказ — `error: <code>: <message>`, exit `1`
  (`PlanBoardError.code`, включая `not_found`/`stale_set`/`run_busy`).
  Печатать в самом обработчике, **не** через `reportBoardError` (он знает только
  Board/CliInput/CardCheckpoint ошибки, `cli.ts:1652-1666`).
- Adapter не запускает сессий, не пишет `run.json`, не создаёт команду.

**Как.**
1. Добавить поле в `CliOptions` и ветку в `parseArgs`.
2. Валидацию взаимных исключений — по образцу `--team-run` (`:690-706`).
3. Поправить stray-guard `:720-729` (см. «Что»).
4. Обработчик `runBoardFromPlan(projectDir, options): number` рядом с
   `runBoardTask`; catch `PlanBoardError`/`RunBusyError` → печать кода.
5. Тесты (`cli-board-from-plan.test.ts`, spawn CLI в temp-каталоге):
   - «creates tasks from an accepted plan and prints mapping»: fixture
     (A,B слой0 disjoint, C слой1 ← A,B), `deus.json` с
     `implement.mode="C1"`; доска с командой `coding`; после — 3 задачи,
     `depends_on` C→{A,B}, mapping-файл, stdout содержит `cardId -> bt-…`;
   - «does nothing when the adapter is disabled»: mode отсутствует/`off`;
     доска уже имеет 1 задачу → exit 1 `invalid_input`, число задач 1;
   - «refuses before writing on an invalid plan»: битый JSON, 9 карточек,
     dangling `dependsOn` → exit 1, задач 0;
   - «refuses a repeat with the same hash and a drift with live tasks»:
     повтор → exit 1, число задач неизменно; изменённый файл → exit 1,
     pinned hash в stderr, статусы неизменны;
   - «refuses while a team run holds the project lock»: взять `run.lock`
     (kind `team`) → exit 1 `run_busy`, задач 0;
   - «two concurrent adapters create exactly one set»: два spawn'а
     одновременно, один exit 0, другой exit 1; задач ровно 3, mapping один;
   - «requires an existing team and a team name»: нет `--team-name` → exit 1;
     команды нет → `not_found`, задач 0, подсказка `--team-add`;
   - «rejects incompatible flags»: `--board-from-plan` + `--team-run` → exit 1;
     stray-guard не отклоняет `--board-from-plan --team-name`.
6. Проверить, что `--board` после успеха показывает 3 задачи с
   `depends_on`/`flow=session` (существующий вывод, без правок board).

**Зависимости/деградация.** Зависит от C1, C2 (парсер плана), C4. Config off →
ни одного открытия доски на запись. Ошибка плана/команды/lock — fail-closed до
записи.

**Как проверить.**
- `node --import tsx --test src/__tests__/v2/cli-board-from-plan.test.ts` → зелёные.
- `node --import tsx --test src/__tests__/v2/cli-board.test.ts src/__tests__/v2/cli-team.test.ts`
  → без регрессий.
- `npm run typecheck` → 0.

**Откат.** `git checkout -- src/v2/cli.ts`; новый тест удалить (`rm -f`).

---

### C5a. Crash-guard `--team-run` — partial-набор не исполняется до claim

**Type:** exploratory
**Files:** `src/v2/plan-board-guard.ts` (новый), `src/v2/team.ts`,
`src/__tests__/v2/plan-board-guard.test.ts` (новый)
**Статус:** выполнен (2026-12-12): 14/14 новых тестов, 289/289 регрессий
(team + cli-team + board-graph), `npm run typecheck` → 0.

**Зачем.** SPEC §4.8/§8.6 (вариант A): после crash adapter'а project lock
освобождается (stale pid takeover), а marker-`backlog` частичного набора ready
(`board-ready.ts:43-45`; `planTeamTasks` берёт backlog, `team.ts:747-779`);
`recoverRunningTasks` (`team.ts:2514-2562`) трогает только `running`. Без guard
`--team-run` исполняет префикс плана, а повтор adapter'а упирается в
`stale-partial`/`stale_set` — необратимая блокировка. Lock сам crash-окно не
закрывает.

**Что.**
- `src/v2/plan-board-guard.ts`:
  - чистая `findPartialPlanSets(tasks, mappings: TeamMappingsRead)` (без
    fs/Board/clock): группирует `flow=session` задачи по `parseMarker` (C3);
    второй параметр — тип C4 `TeamMappingsRead` (`PlanBoardMapping[]` +
    `problems: {file, hash64, reason}[]`), поэтому reason `invalid_mapping`
    детерминирован; `problems`, не совпавшие с живой группой, игнорируются.
  - Оболочка `detectPartialPlanSet(board, { projectDir, teamId })`:
    `listTeamTasks(board, teamId)` + `readTeamMappings`; возвращает
    `{ ok: true, ignoredDeadGroups: string[] } |
     { ok: false, findings: Array<{hash16, markerTaskIds, doneMarkerIds,
     reason, detail}>, message }`.
    `doneMarkerIds` непуст → сообщение несёт done-remedy (§1.1 строка 4).
    Модуль **не импортирует** `team.ts` (иначе цикл) и сам ошибок не бросает.
- Правило partial — §1.9: группа marker'ов одного hash16; live = не
  `done`/`cancelled`; группа без live задач игнорируется; сравнение с mapping —
  по маркерам группы **без `cancelled`** (`done`+live): recovery с
  cancelled-предшественниками того же hash16 проходит, а отмена одной задачи
  полного набора даёт `incomplete_mapping` (fail-closed). Partial = live-группа
  без mapping / с несовпадающим множеством `taskId` / с битым или
  неоднозначным (>1 по префиксу) mapping.
- `src/v2/team.ts` — одна точка: после `acquireProjectLock` и
  recovery/crash-note блока, до `worktreeStatus`/baseline/claim:
  ```ts
  const guard = detectPartialPlanSet(board, { projectDir, teamId: options.teamId });
  if (!guard.ok) throw new TeamError("partial_set", guard.message);
  ```
  Exit 1 через общий CLI-catch (`cli.ts:2430-2433`); `--resume` guard не
  обходит.
- Сообщение: hash16, task ids, причина и первое действие —
  `run --board-from-plan <plan.json> --team-name <name>`; вторая ветка для
  `mode != "C1"` — включить C1 **или** отменить marker-задачи набора; при
  `done`-marker'е — remedy «новая команда» (§1.1 строка 4). Ни auto-cancel, ни
  auto-repair.
- Ready-предикат (`board-ready.ts`), `--board-graph`, `planTeamTasks` не
  меняются — C15 parity сохраняется.

**Как.**
1. Написать модуль (чистая функция + оболочка) поверх C3/C4; Board API —
   `listTeamTasks`/`readTeamMappings`, без новых запросов к БД.
2. Unit-тесты (`plan-board-guard.test.ts`) на синтетических tasks/mappings:
   - «refuses a live marker group without a mapping»: 2 `backlog`-marker'а,
     mapping нет → finding `no_mapping`, сообщение содержит hash16 и
     `--board-from-plan`;
   - «accepts a complete mapping»: mapping с тем же множеством taskId → ok;
   - «accepts a recovered set with cancelled predecessors of the same hash16»:
     старые маркеры `cancelled`, новый live-набор того же hash16, mapping ==
     новый набор → ok (recovery-путь замкнут; без исключения `cancelled` тест
     красный);
   - «accepts a complete mapping with done and backlog members»: группа
     `done`+`backlog`, mapping покрывает все не-cancelled → ok (прерванный
     полный набор не запирается);
   - «refuses an incomplete or foreign mapping»: mapping без одного taskId /
     с лишним taskId → `incomplete_mapping`;
   - «refuses when one task of a complete set is cancelled»: mapping содержит
     taskId отменённой задачи, из группы она исключена → `incomplete_mapping`
     (cancel-семантика: выход — отменить остальных);
   - «ignores closed marker groups»: все маркеры `cancelled` (или `done`) →
     ok + `ignoredDeadGroups` (superseded после crash-cancel не запирается);
   - «refuses a corrupt or ambiguous mapping for a live group»: битый файл и
     два mapping'а с одним 16-префиксом → `invalid_mapping`; битый mapping без
     совпадения с живой группой → ok (забота adapter'а);
   - «names the new-team remedy when a live group contains a done marker»:
     live-группа + один `done`, mapping нет → finding с `doneMarkerIds`,
     сообщение содержит «новая команда»;
   - «ignores non-marker tasks and other teams»: обычные `goal`, marker'ы чужой
     команды → ok.
3. Интеграционные тесты на temp-каталоге + реальная доска (git не нужен:
   отказ происходит до `worktreeStatus`):
   - «refuses a partial set left by a simulated crash before any claim»:
     3 задачи, у двух marker этого hash, mapping нет; `runCodingTeam` с
     executor-счётчиком → reject `TeamError`/`partial_set`, 0 вызовов
     executor, статусы до/после равны;
   - «stale lock takeover does not mask the guard»: `run.lock` с pid
     завершённого `spawnSync` (образец `team.test.ts:2229-2243`) + partial →
     тот же отказ (освобождение lock'а не маскирует);
   - «recovery by the adapter clears the guard»: после отказа прогнать
     `runPlanBoardAdapter` (C4, `recover`: backlog-маркеры отменены → те же
     задачи `cancelled` с тем же hash16, создан полный набор + mapping) →
     `detectPartialPlanSet` возвращает ok, второй `--team-run` проходит guard
     (полный team-run проверяется C6);
   - «resume with a partial set is refused»: `--resume` тем же guard'ом →
     `partial_set` до baseline.

**Зависимости/деградация.** Зависит от C3 (`parseMarker`) и C4
(`readTeamMappings`). Ложный отказ (битый mapping рядом) — fail-closed, лечится
adapter'ом/починкой файла; пропуск partial невозможен: live-группа без mapping
всегда finding. Guard не запускает сессий и не пишет доску.

**Как проверить.**
- `node --import tsx --test src/__tests__/v2/plan-board-guard.test.ts` → зелёные.
- `node --import tsx --test src/__tests__/v2/team.test.ts src/__tests__/v2/cli-team.test.ts src/__tests__/v2/board-graph.test.ts`
  → без изменений ожиданий (обычные наборы без marker'ов guard не трогает).
- `npm run typecheck` → 0.

**Откат.** `rm -f src/v2/plan-board-guard.ts src/__tests__/v2/plan-board-guard.test.ts`;
`git checkout -- src/v2/team.ts` (единственная tracked-правка карточки).

---

### C6. Team-run по созданным задачам — параллель слоя, serial-рёбра, serial merge, изоляция

**Type:** exploratory
**Статус:** выполнен (2026-12-12): 7/7 новых тестов, 271/271 регрессий
(team + cli-team), board-graph 18/18, `npm run typecheck` → 0. Prod-код не менялся.
**Где:** `src/__tests__/v2/plan-board-fixture.ts` (новый, test-only helper),
`src/__tests__/v2/plan-board-run.test.ts` (новый). Prod-код не меняется:
дефект C3/C4 возвращается владельцу карточки.

**Зачем.** SPEC §2/§8.9–§8.11: adapter бесполезен, если `--team-run` не исполняет
набор по слоям, не сериализует merge и не сохраняет C16/C18-семантику. Здесь
проверяется стык adapter ↔ team, а не новый runtime-код.

**Что (fixture).**
- `plan-board-fixture.ts` — **собственные** helper'ы, скопированные по образцу
  `team.test.ts` (там они не экспортируются: `makeRepo:92`, `fakeExecutor:136`,
  `teamOptions:184`): `makeFanoutRepo()`, `fanoutBoard(repo)`,
  `journalExecutor(options)`, `runFanoutTeam(...)`. `team.test.ts` **не
  правится** и не рефакторится.
- `journalExecutor`: записывает `{taskId, start, finish, prompt, files}`;
  применяет изменения к worktree (пишет объявленные `files`, как
  `team.test.ts:1192`), иначе merge даст `skipped` (`gitflow.ts:321-323`) и
  задача уйдёт в review; опционально — барьер «все стартовавшие сессии
  дождались N», с явным fail-режимом (таймаут). Если карточка не декларирует
  `files`, executor пишет детерминированный файл по cardId (например,
  `src/<cardId>.ts`): иначе merge даст `skipped`, задача уйдёт в `review`, а
  следующая (ready требует `done`) никогда не стартует.
- Plan: `A`,`B` (слой 0, `files:["src/a.ts"]`, `files:["src/b.ts"]`),
  `C` (слой 1, `dependsOn:["A","B"]`, `files:["src/c.ts"]`).
- Adapter создаёт задачи (`runPlanBoardAdapter`), `runCodingTeam` исполняет.

**Проверки тестами.**
1. «runs the layer in parallel and waits for both before the next layer»:
   интервалы A/B пересекаются (max concurrency ≥2), C стартует после `done`
   обоих; все сессии — session-путь.
2. «serializes overlapping or undeclared files in one layer»: план без `files`
   (или с общим файлом) → B стартует только после finish A;
   `--board-graph` до старта показывает только A.
3. «serializes unordered overlapping cards across layers»: слой0 `P:[p]`,
   `A:[a]`; слой1 `B dependsOn P, files:[a]` → B не стартует, пока A не
   завершится (ребро `B→A` из C3); graph показывает зависимость.
4. «keeps merge serialized and runs the per-card post-merge gate»:
   - каждый merge-коммит — `--no-ff` с **двумя** родителями; их число равно
     числу успешно слитых карточек;
   - цепочка: для последовательных merge-коммитов `M1..Mk`
     `git merge-base --is-ancestor M_i M_{i+1}`; первая родительская линия
     монотонна;
   - чередование под `mergeLock` наблюдаемо по двум названным источникам:
     finish сессии/merge из журнала fixture и gate-лог (`DEUS_GATE_LOG`,
     образец `team.test.ts:3323-3339`), где каждая gate-команда пишет HEAD и
     taskId: `merge(M_i)` завершён → gate `M_i` видит HEAD с merge `M_i` →
     начинается `merge(M_{i+1})`;
   - `final-gate.json` записан, exit 0. **Никакого** ассерта «нет
     merge-коммитов с двумя родителями».
5. «isolates one failing card»: gate у B failed → A `done`, B в `review`/
   `blocked` по существующей семантике, exit 2, `team.json` содержит обе;
   соседняя не откатывается (паттерн C16-теста).
6. «keeps C18 final gate semantics on aggregate failure»: минимум одна карточка
   успешно слита (иначе HEAD == baseline → гейт `skipped`, а не exit 1),
   aggregate ломается на сумме → exit 1 + `final-gate.json`; сравнивается HEAD
   после всех merge'ей (внешняя поломка, `externalHead`) и после финального
   гейта — равны, т.е. гейт не откатил merge'и (baseline-HEAD сравнивать нельзя:
   ≥1 merge его двигает). Образец — `team.test.ts:3260+`
   («runs/fails the final gate…»).
7. «creates no stack runs and no verify steps»: после adapter+team-run нет
   `.deus/runs/run-*/…/card.json`, нет stack-сессий; все задачи `flow=session`.

**Как.**
1. Написать fixture-модуль (собственные helper'ы) и тест; не менять
   `team.test.ts` и prod.
2. После adapter — проверить доску до запуска: 3 задачи, `depends_on` C.
3. Если team-run не видит задачи — вернуть дефект в C4, не подкручивать
   ожидания C15/C16.
4. Прогнать существующие `team.test.ts`, `cli-team.test.ts`,
   `board-graph.test.ts`, `final-gate`-тесты без правок ожиданий.

**Зависимости/деградация.** Зависит от C5 и C5a (guard уже стоит до claim).
Если team-run падает на полном наборе — дефект контракта adapter'а
(задача/зависимость), а не повод менять team. Crash/partial-сценарий — C5a,
здесь не дублируется. Live/paid не запускаются; вся проверка — fake executor.

**Как проверить.**
- `node --import tsx --test src/__tests__/v2/plan-board-run.test.ts` → зелёные.
- `node --import tsx --test src/__tests__/v2/team.test.ts src/__tests__/v2/cli-team.test.ts`
  → без изменений.
- `npm run typecheck` → 0.

**Откат.** `rm -f src/__tests__/v2/plan-board-run.test.ts
src/__tests__/v2/plan-board-fixture.ts`; prod не менялся.

---

### C7. Метрика фикстуры: critical-path proxy layered vs serial

**Type:** exploratory
**Статус:** выполнен (2026-12-12): тест 1/1 дважды, `layers=2`,
`proxy={serial:3, layered:2}`, `maxParallel={serial:1, layered:2}`,
`outcomesEqual=true`; `npm run typecheck` → 0; регрессия C6 7/7. Prod не менялся.
**Где:** `src/__tests__/v2/plan-board-metric.test.ts` (новый);
helper'ы импортируются из `plan-board-fixture.ts` (C6).

**Зачем.** SPEC §8.12/Q6: приёмка требует детерминированного доказательства
latency-выигрыша без live-прогонов; счётчики сессий этого не доказывают.

**Что.**
- Два прогона одного fixture:
  - `serial` — план без `files[]` (все пары получают serial-рёбра → цепочка);
  - `layered` — `A`,`B` disjoint в слое 0, `C` в слое 1 ← A,B.
- **Виртуальные часы** (в тесте, без wall-clock и без `setTimeout` для логики):
  `VirtualClock { now: number }`; сессия получает `start = clock.now` (read-only,
  без мутаций до finish), `finish = start + 1`; при завершении
  `clock.now = Math.max(clock.now, finish)`. Мутации — только в одной точке
  (журнал под mutex-очередью теста).
- `proxy = max(finish)` по журналу интервалов; `maxParallel` — максимум
  одновременно открытых интервалов; `layers` — из `planBoardLayout`.
- Барьер **только** в layered-ветке, ровно на 2 участника (A,B); реализация —
  `Promise.race` с таймаутом (например, 5000 ms), таймаут = явный fail теста с
  диагностикой («параллель не наблюдена»), а не зависание. В serial-ветке
  барьера нет.
- Одинаковые fake-исходы обоих прогонов: все gate passed, per-card исходы и
  `final-gate` вердикт совпадают.
- Артефакт: JSON в `t.diagnostic` (путь в `os.tmpdir()` — справочный):
  `{layers, maxParallel:{serial,layered}, proxy:{serial,layered},
  cards:[…], outcomesEqual:true}`. Числа обязательно попадают в evidence C9.
- Утверждения (точные, не «≤ наивно»):
  - `serial.proxy === 3`, `layered.proxy === 2` (три карточки, длительность 1);
  - `layered.proxy < serial.proxy`;
  - `layered.maxParallel === 2`, `serial.maxParallel === 1`;
  - `layers === 2`; повторный прогон даёт те же числа; `outcomesEqual`.

**Как.**
1. Собрать `journalExecutor` из fixture (C6) с виртуальными часами и барьером.
2. Прогнать оба набора через `runPlanBoardAdapter` + `runCodingTeam`; proxy —
   из журнала.
3. Вывести JSON диагностикой; числа процитировать в evidence C9.
4. Не добавлять production-хуки/таймеры; метрика живёт только в тесте.

**Зависимости/деградация.** Зависит от C6. Если layered даёт 3 или
`maxParallel < 2` — дефект fixture/слоёв (C3/C4), вернуть владельцу. Live не
используется. При срабатывании таймаута барьера тест падает красным, а не висит.

**Как проверить.**
- `node --import tsx --test src/__tests__/v2/plan-board-metric.test.ts` →
  зелёный; диагностика содержит слои, maxParallel и оба proxy.
- `npm run typecheck` → 0.

**Откат.** `rm -f src/__tests__/v2/plan-board-metric.test.ts`; C6-файлы и prod
не менялись.

---

### C8. Docs delta — C1 и crash-guard описаны, старый отказ убран, C17 не противоречит C20/C21

**Type:** mechanical
**Files:** `src/v2/docs/fanout.md`, `src/v2/docs/config.md`,
`src/v2/docs/board.md`, `src/v2/docs/team.md`, `src/v2/docs/files.md`,
`src/v2/README.md`, `invariants/fanout.md`, `invariants/team.md`,
`SYSTEM_INVARIANTS.md`, `INDEX.md`

**Зачем.** SPEC §8.14: `fanout.md:40` сейчас утверждает, что `fanout.implement`
не принимается; поведение C1 и crash-guard `--team-run` должно быть описано.
Плюс C17 в `invariants/fanout.md:7` после C1 начнёт противоречить C20, а
`team.ts` получает новый инвариант (C21). `DESIGN-FANOUT.md` не правится
(SPEC §5).

**Что.**
- `src/v2/docs/fanout.md`: заменить строку про отказ; добавить раздел
  «Режим C1 — adapter план → доска»: config `fanout.implement`, команда,
  `files[]` и serial default (включая кросс-слоевые пары), mapping-путь/
  содержимое, состояния набора и приоритет, project lock (`run_busy`),
  «0 живых, кроме неотменённого остатка» при ошибке,
  «live не критерий», «adapter не создаёт команду и не запускает сессий».
  Отдельным абзацем — crash-окно: «project lock закрывает живое окно; после
  crash partial-набор ловит guard `--team-run` (`partial_set`) до claim;
  recovery — повторный adapter; lock guard не заменяет».
- `src/v2/docs/config.md`: `implement {mode, maxParallel}` с дефолтами/
  диапазонами и явной оговоркой «снимок намерения; пул — `--team-parallel`».
- `src/v2/docs/board.md`: строка CLI-команды `--board-from-plan` + абзац:
  mapping в `.deus/fanout/<teamId>/`, задачи `flow=session`, pinned hash,
  отказ при живом наборе и при terminal-наборе с `done` (remedy: новый hash
  невозможен без правки SPEC — сослаться на docs/fanout); строка, что
  `--team-run` отказывает `partial_set` на partial-наборе.
- `src/v2/docs/team.md`: абзац «Fan-out guard»: отказ `partial_set` до claim,
  сообщение с `--board-from-plan`, `--resume` не обходит, ready/граф не
  меняются, `done`-marker → новая команда.
- `src/v2/docs/files.md`: строки модулей `src/v2/plan-board-core.ts`,
  `src/v2/plan-board.ts`, `src/v2/plan-board-guard.ts`.
- `src/v2/README.md`: описание `fanout.md` → «A, B и C1».
- `invariants/fanout.md`: **поправить C17** — убрать `fanout.implement` из
  списка неизвестных ключей (оставить «`fanout.review/verify/plan`; неизвестные
  ключи внутри принимаемых блоков»), и добавить **C20 — adapter план→доска
  (режим C1)**: config opt-in, mapping+hash, полная serial-политика (в т.ч.
  кросс-слоевая), project lock, ноль живых задач (кроме неотменённого остатка),
  C15 parity.
- `invariants/team.md`: добавить **C21 — crash-guard partial-набора**: live
  marker-группа без полного/единственного mapping → `--team-run` отказ
  `partial_set` до claim; lock после crash не заменяет guard; recovery —
  повторный adapter; закрытые (done/cancelled) группы не запирают; проверки —
  тесты C5a.
- `SYSTEM_INVARIANTS.md`: строка Fan-out → «C17 режим A, C19 режим B, C20 C1»;
  строка Team → «C7, C8, C15, C16, C18, C21».
- `INDEX.md`: `docs/fanout.md` — «режимы A, B, C1»; `invariants/fanout.md` —
  «C17/C19/C20»; `invariants/team.md` — «C7/C8/C15/C16/C18/C21»;
  DESIGN-FANOUT не переводить в «реализовано».

**Как.**
1. Писать только реализованное C1–C7 и C5a; не обещать auto-handoff/C2.
2. Grep-проверки:
   - `grep -rn "fanout.implement" src/v2/docs/ invariants/fanout.md` — нет
     формулировок «не принимается/неизвестный ключ»; есть описание режима;
   - `grep -n "C17" invariants/fanout.md` — строка не перечисляет
     `fanout.implement` как неизвестный;
   - `grep -n "C20" invariants/fanout.md SYSTEM_INVARIANTS.md INDEX.md`;
   - `grep -n "C21" invariants/team.md SYSTEM_INVARIANTS.md INDEX.md`;
   - `grep -n "partial_set" src/v2/docs/fanout.md src/v2/docs/team.md src/v2/docs/board.md invariants/team.md`;
   - `grep -n "plan-board" src/v2/docs/files.md`;
   - `grep -n "board-from-plan\|run_busy" src/v2/docs/board.md src/v2/docs/fanout.md`.
3. `npm run typecheck` (на случай правок кода рядом).

**Зависимости/деградация.** Зависит от C1–C7 и C5a: описывается финальное
поведение. Docs-only; runtime не меняется.

**Как проверить.** Все grep'ы выше дают ожидаемые строки; старый отказ не
найден; `npm run typecheck` → 0.

**Откат.** `git checkout --` перечисленных документов.

**Статус:** выполнен (2026-12-12): grep-набор карточки зелёный (старый отказ
убран, C20/C21/`partial_set`/`plan-board`/`board-from-plan` на местах);
`npm run typecheck` → 0.

---

### C9. Final gate — приёмка SPEC §8 и evidence

**Type:** mechanical
**Files:** без правок кода; отчёт `.context/fanout-modeC1-verification.md`

**Зачем.** SPEC §8/§6: «готово» подтверждается командами и выводом. Нужен
финальный прогон, сверка покрытия и durable evidence.

**Что.**
1. `npm run typecheck` → exit 0.
2. `npm test` → exit 0, 0 fail; отдельно зелёные: `config`, `stack-plan`,
   `plan-board-core`, `plan-board`, `plan-board-guard`, `plan-board-run`,
   `plan-board-metric`, `cli-board-from-plan`, `stack`, `team`, `cli-team`,
   `board`, `board-graph`, `lock`, `fanout`, `plan-fanout`, `card-stack`,
   `pipeline`.
3. Пройти таблицу §4: каждая строка SPEC §8 имеет карточку и названный тест.
4. `git status --short` → только ожидаемые файлы (config, stack-plan, stack,
   lock, plan-board-core, plan-board, plan-board-guard, team, cli, тесты,
   доки); `PLAN.md` — рабочий артефакт; `SPEC.md` untracked (не коммитить).
5. Записать `.context/fanout-modeC1-verification.md`: команды, exit codes,
   число тестов, имена ключевых кейсов, **числа** метрики C7 (serial=3,
   layered=2, maxParallel), путь к артефакту — справочный; строкой —
   «live/paid прогоны не запускались».
6. Коммит/пуш не делать без явной команды пользователя.

**Зависимости/деградация.** Зависит от C1–C8. Красный тест → вернуть
карточку-владельцу, не менять ожидание. Если `npm test` падает на несвязанном
suite — зафиксировать как отдельный дефект, не глушить.

**Как проверить.** Все команды выше exit 0; таблица §4 без пустых ячеек;
evidence содержит реальные числа и ни одного live-запуска.

**Откат.** Не требуется (правок кода нет; отчёт можно удалить).

**Статус:** выполнен (2026-12-12): `npm run typecheck` → 0; `npm test` →
1422 pass / 0 fail; 18 поименованных сьютов зелёные по отдельности; таблица
§4 без пустых ячеек; evidence —
`.context/fanout-modeC1-verification.md` (числа C7: serial proxy=3,
layered=2, maxParallel 1/2).

---

## 4. Покрытие критериев приёмки SPEC §8

| SPEC §8 | Критерий (сокращённо) | Карточка | Проверка |
|---|---|---|---|
| 1 | `fanout.implement {mode:"C1"}` принимается; неизвестный ключ/значение, `mode` вне `off|C1`, `maxParallel` вне диапазона → `invalid_input` до сессии | C1 | «parses implement fan-out settings and applies defaults», «rejects invalid implement fan-out settings», `npm test` |
| 2 | adapter off/отсутствует → exit 1 `invalid_input`, 0 задач | C5 | «does nothing when the adapter is disabled» (счёт до/после) |
| 3 | fixture: 3 задачи `flow=session`, `depends_on` C→{A,B}, mapping с `planHash`/`kind`/`files[]`, stdout mapping | C3, C4, C5 | «creates one session task per card…», «creates tasks from an accepted plan and prints mapping», «normalizes missing kind…» |
| 4 | пересечение/незадекларированные `files` → сериализация наблюдаема; graph не показывает одновременно ready | C3, C6 | «treats undeclared or overlapping files as serial…», «serializes unordered overlapping cards across layers», «serializes overlapping or undeclared files in one layer» |
| 5 | повтор с тем же hash+командой → exit 1, число задач не изменилось; другой hash при live → exit 1 с pinned hash, задачи не тронуты | C4, C5 | «refuses a second run with the same hash…», «refuses a changed plan while old tasks are live», «refuses a foreign partial set…», CLI-кейс |
| 6 | crash-окно (§4.8): partial любого hash → `--team-run` отказ до claim, сообщение → повторный adapter; освобождение lock после crash не маскирует | C4, C5a | «refuses a partial set left by a simulated crash before any claim», «stale lock takeover does not mask the guard», «recovery by the adapter clears the guard», «accepts a recovered set with cancelled predecessors of the same hash16», «accepts a complete mapping with done and backlog members»; unit-кейсы C5a |
| 7 | невалидный план (битый JSON, >8, dangling dep) → exit 1, 0 задач | C2, C5 | «rejects malformed files declarations» (плюс parser), «refuses before writing on an invalid plan» |
| 8 | `kind` в mapping и контексте; роутинга нет, все session, без stack/verify | C3, C4, C6 | «builds a deterministic task snapshot…», «creates no stack runs and no verify steps» |
| 9 | team-run: слой0 параллельно (пул ≥2), слой1 после done обоих; merge сериализован; per-card gate; финальный гейт C18 | C6 | «runs the layer in parallel…», «keeps merge serialized and runs the per-card post-merge gate» |
| 10 | падение одной карточки изолировано (сосед `done`, упавшая `review`, exit 2, `team.json`) | C6 | «isolates one failing card» |
| 11 | aggregate-провал → final gate exit 1 + `final-gate.json`, HEAD не откачен | C6, C9 | «keeps C18 final gate semantics on aggregate failure» (≥1 успешный merge) + существующие C18-тесты |
| 12 | метрика: critical-path proxy layered ≤ serial при равных исходах; артефакт печатает слои/параллель/proxy | C7 | «critical-path» тест + диагностика; exact 3 vs 2 |
| 13 | совместимость: без `implement` — прежнее поведение; suites A/B/team/board зелёные; `npm test`/`typecheck` — 0 | C1, C9 | C1 deepEqual; C9 полный прогон |
| 14 | доки: `fanout.md` больше не утверждает, что `fanout.implement` не принимается; C1 и crash-guard описаны | C8 | grep-проверки C8 |

Примечания к §8.5/§8.9:

- повтор **того же** hash отклоняется всегда (строка 1 таблицы §1.1), включая
  случай, когда все задачи набора уже `cancelled`: SPEC §8.5 требует отказа;
- «другой hash при живых задачах» — live = не терминальные статусы; набор,
  дошедший до `done`, тоже блокирует новый hash (отказ `stale_set`) — это
  следствие буквы SPEC §4.4, см. §1.8;
- §8.4 проверяется дважды: внутри слоя (C6 кейс 2) и между слоями (C6 кейс 3).

## 5. Что этот план сознательно не делает

- Не реализует C2 (шарды одной карточки), auto-handoff stack→team, единый run
  kind и kind-роутинг `mechanical → implementer-local`.
- Не меняет `board.ts`, `board-ready.ts`, `stack.ts` (кроме
  опционального поля в промпте C2), `card-stack.ts`, права, агентов, модели,
  `pricing.ts`, `registry.ts`. `team.ts` меняется ровно одной точкой —
  crash-guard `partial_set` (C5a); вторая правка вне adapter'а — `RunKind`
  в `lock.ts` (метка lock'а).
- Не вводит staging-статусы, авто-repair/авто-`cancel` partial-набора и
  «операторский только-ручной режим»: выбран guard `--team-run` (SPEC §4.8),
  он только отказывает прогон и направляет оператора к повторному adapter'у.
- Не рефакторит `team.test.ts` и не выносит общие helper'ы: новые тесты
  самодостаточны.
- Не добавляет колонок/миграций БД, новых агентов и permission-правил.
- Не создаёт команду/доску молча и не запускает сессии из adapter'а.
- Не делает автоматического revert/bisect при aggregate-провале (C18).
- Не правит `DESIGN-FANOUT.md` и `SPEC.md` (расхождения — §1.8, правка SPEC —
  отдельным решением).
- Не делает live/paid прогонов и не считает их evidence.
- Не коммитит и не пушит.

## 6. Точки остановки и коммита

1. После C1+C2: config и схема плана расширены, legacy-поведение не изменилось.
2. После C3: чистое ядро (слои, полные serial-рёбра, mapping) проверено без доски.
3. После C4+C5: рабочий сценарий S1 (adapter → 3 задачи → mapping), off/refusals,
   межпроцессный lock; откат C4 не задевает C3 (разные файлы).
4. После C5a: crash-guard `--team-run` (отказ `partial_set` до claim, stale-lock
   takeover не маскирует, adapter-recovery снимает guard).
5. После C6: набор исполняется team-run по слоям, C16/C18-семантика цела.
6. После C7: метрика и DoD-фикстура.
7. После C8: docs delta.
8. После C9: финальный gate и evidence.

Коммит на любой точке — **только после явной команды пользователя**. Архивация
задачи (`tasks/2026-12-12-fanout-modeC1/`) выполняется после закрытия, не этим
планом. Откаты всех карточек не требуют промежуточных коммитов: новые файлы
удаляются поштучно, tracked-файлы — `git checkout --`.

## 7. Preflight-ответы (перед карточками)

| Вопрос | Ответ |
|---|---|
| Сбой на проде | Ошибка до первой задачи → 0 живых задач; после частичного создания → best-effort `cancel` (actor `fanout-adapter`), mapping не пишется, failed ids — в stderr и событиях; повтор идемпотентен. Crash adapter'а (partial-набор после освобождения lock) → `--team-run` отказывает `partial_set` до claim; recovery — повторный adapter (`recover`/`stale-partial`). |
| Нагрузка ×10 | `MAX_CARDS=8`; пар ≤28 на слой-набор, проверка всех пар ≤28; Board-транзакции по одной задаче; adapter бесплатен и без сессий. |
| Параллельные запуски | adapter ↔ adapter/team/pipeline/swarm исключены project lock (`run_busy`); check и create под одним lock; mapping без перезаписи (`linkSync`). После crash pid lock освобождается и partial не маскирует — его ловит guard `--team-run` (C5a). Ручные board-команды во время создания возможны — компенсация best-effort и marker-recovery. |
| Другие вызывающие | `--team-run` получает один preflight-отказ `partial_set` (C5a); ready-предикат, `--board-graph` и `--board` не меняются; новые задачи — обычные `depends_on`; adapter — единственный writer mapping'а. |
| Наблюдаемость | stdout `cardId -> taskId` + layer/kind/files/depends_on; stderr `error: <code>: …` (`invalid_input`/`not_found`/`stale_set`/`run_busy`/`partial_set` с hash16, task ids и `--board-from-plan`); mapping-файл; события `task/created`/`task/cancelled`; pinned hash в отказе. |
| Новый вектор атаки | `plan.json` — вход оператора; `files[]` только сравниваются как строки и не открываются; mapping-путь = `teamId` из доски + hex-hash (regex-фильтр имён); `parseMapping` строгий; `teamName` — только lookup, команда не создаётся. |
