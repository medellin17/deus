# Code verification — C1 (общий ready-предикат и builder графа)

> Task: `2026-12-06-board-ideas`
> Baseline: HEAD `60c3c8f` + незакоммиченные изменения C1
> SPEC: `SPEC.md`, `Status: confirmed`, `Scope: phase 1 — board core` (§5.1, §8, §9)
> PLAN: `PLAN.md`, `Status: accepted — phase 1`, карточка C1
> Дата проверки: 2026-12-06
> Платные/live-прогоны не запускались.

## Вердикт

**pass** — C1 реализован по карточке; все acceptance-пункты C1, которые можно
проверить в phase 1 до C2/C4–C7, подтверждены запуском. Границы C1 соблюдены:
C2 (render/CLI), C4–C6 (схема v6, `awaiting_spec`) не начаты.

```text
Defect class: none
```

Спорный `waiting`/`unresolved` разобран отдельно в разделе «Спорный момент»:
это уточнение невалидного графа, а не нарушение acceptance; на валидных досках
`waiting` совпадает с SPEC §5.1 дословно. Рекомендация — одна строка в C15.

## Команды и evidence

| # | Команда | Exit | Результат |
|---|---|---|---|
| 1 | `npm run typecheck` | 0 | `tsc --noEmit`, без ошибок |
| 2 | `node --import tsx --test src/__tests__/v2/board-graph.test.ts` | 0 | `tests 11`, `pass 11`, `fail 0` |
| 3 | `node --import tsx --test src/__tests__/v2/team.test.ts src/__tests__/v2/board.test.ts src/__tests__/v2/lead.test.ts` | 0 | `tests 137`, `pass 137`, `fail 0` |
| 4 | `node --import tsx --test src/__tests__/v2/board-graph.test.ts src/__tests__/v2/team.test.ts src/__tests__/v2/board.test.ts src/__tests__/v2/lead.test.ts` | 0 | `tests 148`, `pass 148`, `fail 0` |
| 5 | `npm test` (полный прогон, вывод в `/tmp/opencode/deus-full-test.log`) | 0 | `tests 759`, `suites 118`, `pass 759`, `fail 0` |
| 6 | `git diff --check` | 0 | whitespace-ошибок нет |
| 7 | `git status --short` | 0 | только ожидаемые файлы C1 (см. ниже) |
| 8 | `git diff --stat` / `--numstat` | 0 | `lead.test.ts +1/−0`, `board.ts +30/−2`, `team.ts +30/−22` (61 insertions, 24 deletions) |

Фактический статус дерева:

```text
 M src/__tests__/v2/lead.test.ts
 M src/v2/board.ts
 M src/v2/team.ts
?? PLAN.md
?? SPEC.md
?? src/__tests__/v2/board-graph.test.ts
?? src/v2/board-graph.ts
?? src/v2/board-ready.ts
```

`PLAN.md`/`SPEC.md` — untracked на baseline (`git ls-files SPEC.md PLAN.md`
пуст), поэтому сравнить их с закоммиченной версией нельзя; проверено
содержимое (см. «Границы»).

## Acceptance C1

| Пункт C1 / SPEC §5.1, §9 | Evidence | Итог |
|---|---|---|
| Новый чистый `board-ready.ts`: `ReadyCandidate`, `listTeamTasks`, `isReady`, `readyTasks`, `sortReady` | `src/v2/board-ready.ts:31,38,52,64`; импортов `board.ts`/`team.ts`/SQL нет | PASS |
| `status: string`, ready — allowlist (`backlog`, просроченный `claimed`) | `isReady` (`board-ready.ts:38-49`); unit на `awaiting_spec`/`review`/`blocked`/живой и просроченный `claimed` в `board-graph.test.ts` | PASS |
| `listTeamTasks(source, teamId)` без `limit` — единственный источник задач ready/planning | `board-ready.ts:31-36`; `team.ts:282,430`; parity-тест на 1001 задаче (`tasks.length === 1_001`) | PASS |
| Parity (малая доска): `buildTeamGraph().ready === selectReadyTasks` по ID и порядку | тест «matches selectReadyTasks by ID and order on a mixed board»: `done/backlog/blocked`, живой и просроченный `claimed`; `deepEqual(graph.ready, expected)` и `expected = [plain, readyAfterDone, overdue]` | PASS |
| Parity на 1001: ready-задача за старым потолком видна обоим путям | тест «keeps parity past the old 1000-task cap»: 999 filler `priority 10`, `dependent priority 0` на позиции `>= 1000`; `graph.ready === expected`, `ready.includes(dependent)`, `nodes[].ready=true` | PASS |
| `done`-зависимость делает `backlog` ready; не-`done` — нет | unit `requires every dependency to be present and done`; mixed-тест | PASS |
| Циклы self-loop и A↔B: `cycles`, `layer=null`, `unresolved=true`, остальной граф строится | тест «reports self-loops and A<->B without hanging»; Tarjan (`board-graph.ts:95-131`), self-loop через отдельный `selfLoops` | PASS |
| Missing dependency: `unresolved`, диагностика, не ready, потомки тоже unresolved | тест «propagates unresolved through descendants…»: `unresolved=[bt-a,bt-b,bt-c]`, `missingDependencies=[bt-missing]`, `ready=[]`, `waiting=[]` | PASS |
| Битый `depends_on_json`: strict parse, `dependsOnValid=false`, `unresolved`, не ready, диагностика | `board.ts:248-259,280-293`; тест «marks corrupt depends_on_json unresolved and not ready» (`{"not":"an array"}`); `selectReadyTasks` тоже исключает | PASS |
| `Board.claim` fail-closed на битом JSON: `invalid_transition`, статус/lease не меняются | `board.ts:529-536`; тест «fails closed…» (`not json`): `status === "backlog"`, `leaseUntil === undefined` | PASS |
| Слои: цепочка и ромб | тест «computes layers on a chain and a diamond»: 0/1/1/2/3, `layers` плотный | PASS |
| `waiting`: `backlog` с существующими не-`done` зависимостями; не путать с team-`waiting` | mixed-тест: `chained.waiting=true`, `blocked.waiting=false`; `board-graph.ts:228-236` | PASS (см. спорный момент) |
| `edges` — только существующие рёбра; `dependsOn` сохраняет порядок | тест «builds edges only for dependencies present in the team»; `board-graph.ts:250-258` | PASS |
| `readyTasks` без `taskIds`/`TeamError`; `taskIds`/`not_found` остались в `team.ts` | `board-ready.ts:64-74`; `team.ts:433-439` | PASS |
| `selectReadyTasks`/`planTeamTasks` идут через `listTeamTasks`, потолок 1000 снят только здесь | `team.ts:9,282,430`; `grep "limit: 1_000" src/v2/team.ts` → только running/review/waiting (1044, 1260, 1273, 1570, 1691) | PASS |
| `BoardTask.dependsOnValid` обязателен; фикстуры обновлены | `board.ts:82`; `lead.test.ts:25`; `npm run typecheck` 0; полный `npm test` 759/759 | PASS |
| `board-graph.ts` не импортирует `board.ts`/`team.ts`; `board-ready.ts` — тоже | grep импортов: только `board-graph.ts -> board-ready.ts`; в `board-ready.ts` импортов нет | PASS |

### Не входит в C1 (проверять на C2/C7, не считать провалом C1)

- text/mermaid/JSON-рендеры, CLI-флаги, фильтр `--board-status`, exit codes —
  C2. В `src/v2/board-graph.ts` render-функций нет, `src/v2/cli.ts` не изменён.
- Реальная v6-доска с `awaiting_spec` в parity — C7; C1 проверяет предикат
  unit-ом (`status: "awaiting_spec"` → не ready), строки статуса ещё нет до C4.
- `awaitingSpec`-счётчик, `teamExitCode`, `team.json` — C6.

## Границы и регрессии

- **C2 не начат:** новых `renderGraph*`/`showBoardGraph` нет; `cli.ts` не в
  диффе; `board-graph.test.ts` тестирует только builder.
- **C4–C6 не начаты:** `store.ts` не тронут, `BoardStatus` не расширен,
  `awaitSpec`/`markSpecReady` отсутствуют; v6-полей нет.
- **SPEC/PLAN:** `grep "^Status:" PLAN.md` даёт только C1 (`[x] done`); C2 и
  остальные без отметок. Файлы untracked, поэтому git-diff с baseline
  невозможен — это ограничение проверки, не дефект.
- **Потолок 1000:** остался только в team-путях running (1044, 1260, 1273),
  review (1570) и существующем `waiting`-счёте (1691) — ровно как разрешает
  PLAN §1.3/§1.8. В ready/planning (`selectReadyTasks`, `planTeamTasks`)
  `limit` нет.
- **Контракт `selectReadyTasks`:** `taskIds` по-прежнему валидируются с
  `TeamError("not_found")` до фильтрации; дубликаты дедуплицируются Set-ом;
  порядок — глобальный `priority desc, createdAt asc`. Единственное отличие от
  старой реализации — при полностью равных `priority`/`createdAt` и явно
  переданном `taskIds` порядок теперь следует порядку доски, а не порядку
  `taskIds` (stable sort). Контрактом порядок при полном равенстве не задан;
  регрессией не считаю, но тестом не покрыто.
- **`depends_on_json`:** схема `TEXT NOT NULL DEFAULT '[]'`
  (`store.ts:43`), NULL-строк нет; строгий parse не может внезапно заблокировать
  легаси-строки с `[]`.
- **`claim`:** строгий parse стоит после проверки статуса и до проверки
  зависимостей; на backlog/просроченном claimed битый JSON даёт
  `invalid_transition` до записи, транзакция откатывается (тест). На живом
  `claimed` claim по-прежнему возвращает `null` — задача не захватывается,
  fail-closed соблюдён.
- **Один writer/состояние:** `board-ready.ts` — чистые функции; `board-graph.ts`
  — чистый builder без БД и без записи; новых флагов/кэшей/второго источника
  ready нет.
- **Производительность:** `selectReadyTasks` теперь читает всю команду без
  `limit` на каждый вызов (в т.ч. в цикле `team.ts:1686`). Это осознанное
  изменение PLAN §1.8 ради parity; на 1001 задаче тест проходит за ~9 с вместе
  с team-тестами. Отдельного нагрузочного теста нет — вне C1.

## Спорный момент: `waiting` и `unresolved`

- SPEC §5.1: `waiting` — `backlog` с существующими, но не `done` зависимостями.
- C1-карточка: дополнительно «`waiting` не включает unresolved»; тест это
  фиксирует.
- Код: `board-graph.ts:228-236` требует `!nodeUnresolved` и отсутствие missing.

Разбор:

1. На **валидном** графе (нет missing/invalid/cycle) `nodeUnresolved` всегда
   false, и условие сводится ровно к формулировке SPEC: `backlog` + есть
   существующая зависимость не в `done`. Расхождения нет.
2. Расхождение возможно только на **невалидном** графе: задача с missing-за
   висимостью *и* существующей не-`done` зависимостью, либо узел цикла, либо
   потомок unresolved-узла. Все такие доски уже дают диагностику
   `missing_dependency`/`invalid_dependency_json`/`cycle` и по SPEC §5.1/§9
   обязаны завершаться exit 1 (реализация exit-кода — C2). То есть спор идёт о
   составе вспомогательного блока в уже ошибочном выводе.
3. SPEC не задаёт пересечение категорий `waiting`/`unresolved` явно; текст
   «с существующими … зависимостями» допускает чтение «все зависимости
   существуют». Карточка это уточняет в сторону «unresolved показываем только
   в unresolved».

**Классификация:** это не acceptance-дефект и не scope creep; `plan`-дефектом
я это не считаю, потому что код не противоречит ни одному проверяемому
критерию §9, а на валидных досках совпадает с §5.1 дословно. Остаётся
неоднозначность формулировки SPEC. Рекомендация (не блокирует C1): при C8
добавить в C15/SPEC одну фразу «`waiting` не включает `unresolved`; узлы с
missing/invalid/cycle видны только в `unresolved` и диагностике». Если владелец
хочет дословную буквальную семантику §5.1 для mixed-случая, это будет
`plan`-правка (одно условие в builder + тест), а не правка кода «по факту».

## Проходы F/G/H

- **F. Соответствие плану:** все шаги C1 «Что?» реализованы: модуль ready,
  strict parse/`dependsOnValid`, fail-closed `claim`, `listTeamTasks` в
  `selectReadyTasks`/`planTeamTasks`, чистый `buildTeamGraph` с nodes/edges/
  layers/ready/waiting/unresolved/cycles/missing/invalid, parity-тесты.
  Кода вне C1 в диффе нет. → PASS.
- **G. Регрессии:** typecheck 0 и полный `npm test` 759/759; другие
  потребители `BoardTask` (`lead.ts`, `team.ts`) типизируются; `Board.list` без
  `limit` действительно снимает SQL `LIMIT` (`board.ts:863-870`); старые
  `waiting`/review/recovery-выборки не тронуты; второй источник ready не
  появился. → PASS.
- **H. Качество/безопасность:** нет `console.log`/отладочного мусора; ошибки
  оформлены `BoardError`/диагностикой; builder не пишет в БД; новые функции
  чистые; циклический граф не вешает Tarjan; `git diff --check` 0. → PASS.

## Что осталось / не проверено

- C2: текст/mermaid/JSON, CLI, exit 1/0, фильтр — не входят в C1 и не начаты.
- C7: parity на реальной v6-доске с `awaiting_spec`; C6: `awaitingSpec`-счётчик
  и team-итог; C4: v5 read-only/migration — вне C1.
- Платные live-прогоны `--team-run` не запускались (запрещено условиями).
- Полный `npm test` прошёл, но отдельного нагрузочного теста на глубину/размер
  цепочки (>1001) и на полный tie-break `taskIds` нет.
- SPEC.md/PLAN.md untracked: «не тронуты кроме C1» подтверждено только
  содержимым (единственный `Status: [x]` — C1) и списком изменённых файлов;
  git-diff с baseline невозможен.
- `graphify`/`graphify-out` не использовались: граф не инициализирован/не
  требуется для C1.

```text
Defect class: none
```
