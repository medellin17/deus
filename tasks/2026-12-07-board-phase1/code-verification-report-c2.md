# Verification — C2 (text/mermaid/JSON графа, CLI, read-only)

> Репозиторий: `/mnt/disk-e/vibecoding/Project-Systems/deus`
> Baseline: HEAD `60c3c8f` + C1/C2 в рабочем дереве
> SPEC: `SPEC.md` §5.1, §8, §9 (граф); PLAN: `PLAN.md` C2 (`Status: [x] done`)
> Verifier: независимая проверка, код/SPEC/PLAN не правились, коммитов нет.

## Verdict

**pass**

Defect class: none

Все acceptance-пункты C2 подтверждены запуском: typecheck 0, targeted 47/47,
полный suite 781/781, `git diff --check` 0, ручные smoke на временных БД.
Найдены только неблокирующие наблюдения (см. ниже); ни одно не нарушает
acceptance C2 и не требует возврата карточки.

## Команды и evidence

| # | Команда | Exit | Ключевой вывод |
|---|---|---|---|
| 1 | `npm run typecheck` | 0 | `tsc --noEmit`, ошибок нет |
| 2 | `node --import tsx --test src/__tests__/v2/board-graph.test.ts src/__tests__/v2/cli-board.test.ts` | 0 | `ℹ tests 47`, `ℹ suites 7`, `ℹ pass 47`, `ℹ fail 0` |
| 3 | `npm test` | 0 | `ℹ tests 781`, `ℹ suites 121`, `ℹ pass 781`, `ℹ fail 0`, `duration_ms 13120` |
| 4 | `git diff --check` | 0 | пусто |
| 5 | `git status --short` | 0 | только ожидаемые файлы C1/C2 + PLAN/SPEC (см. «Границы») |

Логи: `/tmp/deus-typecheck.log`, `/tmp/deus-c2-tests.log`,
`/tmp/deus-full-tests.log`.

`git status --short`:

```text
 M src/__tests__/v2/cli-board.test.ts   # C2 (аддитивно, 347/0)
 M src/__tests__/v2/lead.test.ts        # C1 (dependsOnValid в фикстуре, 1/0)
 M src/v2/board.ts                      # C1 (strict depends_on + claim)
 M src/v2/cli.ts                        # C2 (+130/0)
 M src/v2/team.ts                       # C1 (ready helper, без limit)
?? PLAN.md
?? SPEC.md
?? src/__tests__/v2/board-graph.test.ts # C1/C2
?? src/v2/board-graph.ts                # C1/C2
?? src/v2/board-ready.ts                # C1
```

`git diff --numstat`: `cli-board.test.ts 347/0`, `lead.test.ts 1/0`,
`board.ts 30/2`, `cli.ts 130/0`, `team.ts 30/22`. Новые тесты C2 не удаляют и не
переписывают существующие (0 удалений в `cli-board.test.ts`).

## Acceptance C2

### Text
- `renderGraphText` печатает `team <name> (<id>) — <status>`, `ready (n):`,
  `layer N:`, `waiting (n): ждёт зависимости`, `unresolved (n):`, `mermaid:`.
  Подтверждено ручным smoke (v5-доска) и `renderGraphText`-тестами.
- Пустая команда → `(no tasks)`; пустой фильтр → `(no tasks match status <csv>)`.
  Smoke: health-board `--board-status done` → exit 0, `(no tasks match status done)`.
- `awaiting_spec` рендерится статусом с суффиксом `ждёт спеку` и не ready
  (`board-graph.test.ts`, renderGraphText-тест).

### Mermaid
- `flowchart TD`; ID узлов `n0`, `n1`, …; метка `<bt-id> <title> (<status>)`.
- Экранирование кавычек: ручной smoke с title `He said "hi"` →
  `n2["... He said \"hi\" (backlog)"]`; тест `renderGraphMermaid`.
- Все рёбра `dep --> task` присутствуют; скрытые фильтром рёбра отбрасываются.
  Smoke: цепочка из 3 задач → 2 ребра `n2 --> n0`, `n0 --> n1`.
- Один блок на команду: smoke с `main` + `research` даёт два `team …` блока;
  `--board-team research` оставляет один блок.

### JSON
- Схема: `version:1`, `generatedAt`, `boardCreated`, `teams[]`
  (`teamId, name, status, nodes, edges, layers, ready, waiting, unresolved,
  cycles, missingDependencies`), `diagnostics[]`.
  Ручной smoke: `team keys: teamId,name,status,nodes,edges,layers,ready,waiting,unresolved,cycles,missingDependencies`.
- Узел содержит `id,title,status,priority,attempt,assignee,model,dependsOn,
  dependencies,layer,ready,waiting,unresolved,missingDependencies` (+ аддитивное
  `dependsOnValid`, см. наблюдения).
- Нет `flow`/`stack_run`: smoke `flow? false stack_run? false`; тест
  `--json prints the board graph without flow or stack_run` (в т.ч. на уровне team).
- stdout — только JSON, stderr пуст на валидном графе (`assert.equal(stderr,"")`
  в тесте). Для цикла/missing stdout остаётся чистым JSON, сообщение — в stderr.

### Фильтр `--board-status`
- CSV из 8 статусов; неизвестное значение → `error: invalid_input`, exit 1;
  `--board-status` без `--board-graph` → `invalid_input`.
- Проекция: `nodes[].ready` не меняется, `team.ready` содержит только видимые
  ready-узлы, рёбра с скрытым концом исчезают, `dependsOn`/`dependencies`
  сохраняют скрытые ID.
- Smoke (`--board-status backlog`, один done + один backlog-зависимый):
  `nodes: bt-… ready=true layer=1`, `team.ready=["bt-…"]`, `edges=[]`,
  `missingDependencies=[]`, `dependsOn=["<done-id>"]`, текст — `deps: <done> (hidden)`.
  Скрытая зависимость не выглядит missing.

### Цикл / self-loop
- Smoke A↔B: exit 1, stderr `error: cycle: bt-b… -> bt-a… -> bt-b…`,
  stacktrace отсутствует (`grep -c "at " = 0`), stdout печатает остальной граф и
  mermaid. Self-loop: тест `exits 1 on a self-loop` →
  `error: cycle: <id> -> <id>`.
- SCC не вешает построение: unresolved-узлы `layer=null`, остальные печатаются.

### Missing / invalid
- Missing: exit 1, stderr
  `error: missing_dependency: <id> is missing bt-ghost`; текст `missing: bt-ghost`;
  JSON `diagnostics:[{code:"missing_dependency",…}]`, `team.missingDependencies`
  заполнен, `node.ready=false`, `unresolved=true`.
- Битый `depends_on_json`: exit 1,
  `error: invalid_dependency_json: <id> depends_on_json is not a string array`;
  текст `битый depends_on_json`; `Board.claim` fail-closed (`invalid_transition`).

### Пустая доска / нет БД
- Нет `.deus`: text `board: not created yet`, exit 0; JSON
  `version:1, boardCreated:false, teams:[], diagnostics:[]`, exit 0; `.deus` не
  создан (smoke + тест).
- Доска есть, задач нет: `team main (team-…) — active\n  (no tasks)`, exit 0.

### Read-only v5
- Smoke: `user_version` до = 5, после = 5; `board_events` 3 → 3.
- `openBoard(dir,{readonly:true})` → `openStoreReadonly` (readonly, `fileMustExist`,
  без `ensureMainTeam`, без миграции). `--board` (не C2, но проверено) тоже
  открывает read-only.
- `.deus` на пустом каталоге не создаётся ни text-, ни JSON-режимом.

### Parity 1001
- `board-graph.test.ts` mix-доска: `graph.ready === selectReadyTasks` по ID и
  порядку.
- 1001 задача (done-зависимость и зависимая за старым потолком 1000):
  `listTeamTasks` возвращает 1001, `graph.ready` === `selectReadyTasks`, ready
  за потолком есть, `nodes[].ready=true`.
- CLI `--json` на 1001: `team.ready === selectReadyTasks`, длина 1000,
  зависимая за потолком присутствует. Оба теста зелёные.

### Коды/конфликты
- `--board-graph` конфликтует с `--board`, `--board-task`, `--team-run`,
  `--wake`, `--wake-status`, `--wake-register`, `--swarm` (`invalid_input`).
- Ошибки — `error: <code>: <message>`, exit 1, без стектрейса (глобальный catch
  в `cli.ts`).

## Границы

- **C3/C4 не начаты** (`ПОДТВЕРЖДЕНО` grep): нет `task/human-message`,
  `addHumanMessage`, `awaitSpec`, `markSpecReady`; `BoardStatus` без
  `awaiting_spec`; `SCHEMA_VERSION = 5`. Вхождения `awaiting_spec` — только
  существующая stack-фаза (`stack.ts`, `pipeline.ts`, `cli.ts`) и allowlist/
  рендер-суффикс графа (разрешено C2).
- **Импорты**: `src/v2/board-graph.ts` импортирует только `./board-ready.ts`;
  `src/v2/board-ready.ts` — без единого импорта. Нет `board.ts`/`team.ts`/
  `better-sqlite3`/`node:fs`.
- **PLAN**: отмечены `[x]` только C1 и C2; C3–C9 — без отметок.
- **SPEC**: `Status: confirmed`, phase 1. Файлы `SPEC.md`/`PLAN.md` — untracked,
  поэтому git-диффа против baseline нет; по содержимому следов правок вне задачи
  не видно. Проверка «тронут только C2» — частичная (см. «Не проверено»).

## Проходы F / G / H

- **F. Соответствие плану**: C2 реализован в заявленных файлах
  (`board-graph.ts` рендеры + `cli.ts`). JSON собирается из `buildTeamGraph`
  (единственный источник), CLI — тонкий adapter. Лишних флагов/полей мини-стека
  нет. *Категория: не выявлено.*
- **G. Регрессии**: `selectReadyTasks`/`planTeamTasks` переведены на общий helper
  (C1); полный suite 781/781 зелёный, включая team/board/lead. Новый `dependsOnValid`
  обязателен — typecheck подтверждает, что все литералы обновлены. `--board-graph`
  не меняет существующие режимы (отдельная ветка `main`, порядок после `--board`).
  Read-only путь не пишет события/схему (evidence выше). *Категория: не выявлено.*
- **H. Качество**: ошибки оформлены кодами без стектрейса; отладочного мусора нет;
  вывод — намеренный `console.log` (stdout) и `console.error` (stderr). Новых
  флагов без второго потребителя нет: `--board-status`/`--board-graph` — CLI-путь,
  `projectGraph` используется в CLI и тестах. *Категория: не выявлено.*

## Наблюдения (не блокеры, verdict не меняют)

1. **[Minor] Ренумерация `layers` при фильтре.** `projectGraph` фильтрует узлы по
   слоям и выбрасывает пустые слои, поэтому в тексте `layer 0` может содержать
   узел с `nodes[].layer = 1` (smoke: hidden done-зависимость). `nodes[].layer`
   сохраняет значение полного графа. SPEC §5.1 говорит «layers считаются по
   полной доске», но не задаёт индексацию после фильтра; тест C2 фиксирует
   текущее (компактное) поведение. Рекомендация — уточнить в SPEC/README, а не
   менять код в C2.
2. **[Minor] `--board-status ""` / `--board-status ,,,`** проходит валидацию как
   пустой фильтр и даёт `(no tasks match status )` exit 0 вместо `invalid_input`.
   Не покрыто тестами; не входит в acceptance C2.
3. **[Minor] Пустой фильтр на повреждённой доске** (есть missing/cycle)
   возвращает exit 1 и печатает диагностику в stderr, хотя строка таблицы SPEC
   «нет совпадений по фильтру → exit 0» формально применима. Диагностика на
   полной доске важнее; поведение защитимо, но стоит зафиксировать.
4. **[Info] JSON-узел содержит аддитивное `dependsOnValid`**, которого нет в
   примере SPEC. Полезно и не ломает схему; при желании — задокументировать в
   README (C8).
5. **[Info] Дублирование waiting-узла** в `layer N` и в секции `waiting`
   (следствие «layers включают waiting, unresolved — отдельно»). Пример SPEC
   §5.1 показывает waiting только в `waiting`; план C2 и тест фиксируют
   дублирование. Трактовка примера как иллюстративной — обоснована, но
   неоднозначна.

## Что не проверено и почему

- **Платный/live `--team-run` и `--swarm`** — запрещены ограничениями; C2 их не
  добавляет. Team-регрессия покрыта unit/integration-тестами (781/781).
- **Реальный mermaid-парсер** — не запускался; проверены только строковые
  инварианты (`flowchart TD`, `n0…`, рёбра, `\"`), как в плане.
- **Git-дифф SPEC/PLAN** — файлы untracked, baseline для diff недоступен;
  проверено только содержимое (C1/C2 отмечены, C3–C9 нет).
- **Windows/CRLF и не-linux окружения** — вне scope, окружение Linux.
- **`--board-status` пустая строка и прочие CLI-края** — см. наблюдение 2;
  отдельного теста нет.

## Итог

Реализация соответствует C2 и SPEC §5.1 на уровне запускаемых проверок.
Возврат в работу не требуется. Defect class: **none**.
