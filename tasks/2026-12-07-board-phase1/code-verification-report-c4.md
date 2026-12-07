# Верификация C4 phase 1 — схема v6: только `awaiting_spec`

> Задача: `2026-12-06-board-ideas`, phase 1, карточка C4
> База: HEAD `60c3c8f` + незакоммиченные C1–C4
> SPEC: `SPEC.md` §5.2, §9; PLAN: `PLAN.md` C4, `Status: accepted — phase 1`
> Проверял: независимый верификатор; код/тесты/SPEC/PLAN не правились

**Verdict: pass**

Разбор карточки C4 (схема v6, `SCHEMA_VERSION = 6`, rebuild `board_tasks`
с новым CHECK на `awaiting_spec`, миграции v5→v6 и v4→v6, идемпотентность,
read-only v5, индексы) прошёл. Acceptance-пункты закрыты, в v6 нет полей
мини-стека, полный suite зелёный.

```text
Defect class: none
```

## 1. Команды и evidence

| # | Команда | Exit | Результат |
|---|---|---|---|
| 1 | `npm run typecheck` (`tsc --noEmit`) | 0 | без ошибок |
| 2 | `node --import tsx --test src/__tests__/v2/board.test.ts` | 0 | 43/43 pass |
| 3 | `node --import tsx --test src/__tests__/v2/cli-board.test.ts` | 0 | 35/35 pass |
| 4 | `node --import tsx --test "src/__tests__/v2/*.test.ts"` | 0 | 750/750 pass |
| 5 | `npm test` (весь suite) | 0 | 795/795 pass, fail 0 |
| 6 | `git diff --check` | 0 | пусто |

Хвост полного прогона:

```text
ℹ tests 795
ℹ pass 795
ℹ fail 0
ℹ skipped 0
```

`git status --short` (только ожидаемые C1–C4 и untracked PLAN/SPEC):

```text
 M src/__tests__/v2/board.test.ts
 M src/__tests__/v2/cli-board.test.ts
 M src/__tests__/v2/lead.test.ts
 M src/__tests__/v2/team.test.ts
 M src/v2/board.ts
 M src/v2/cli.ts
 M src/v2/store.ts
 M src/v2/team.ts
?? PLAN.md
?? SPEC.md
?? src/__tests__/v2/board-graph.test.ts
?? src/v2/board-graph.ts
?? src/v2/board-ready.ts
```

## 2. Acceptance C4

| Критерий | Вердикт | Evidence |
|---|---|---|
| `SCHEMA_VERSION = 6`, новая `SCHEMA` создаёт v6 сразу | PASS | `store.ts`: `SCHEMA_VERSION = 6`; `board.test.ts` — открытие fresh-БД даёт `user_version=6` |
| CHECK на `status` включает `awaiting_spec`; `bogus` отклоняется | PASS | v6-таблица принимает `awaiting_spec` (тест-страница без constraint error); `status='bogus'` → constraint error |
| v5→v6: строки, статусы, индексы, `execution_ref`, `model` сохранены | PASS | v5-фикстура с задачами, `model`, зависимостями, `execution_ref`, событиями → после открытия v6 все поля на месте, события не изменены |
| Partial unique index `idx_board_tasks_execution` сохранён после rebuild | PASS | `PRAGMA index_list(board_tasks)` содержит `idx_board_tasks_execution` |
| `user_version = 6` после миграции | PASS | `PRAGMA user_version` = 6 в v5-фикстуре после открытия |
| v4→v6: `model` добавляется `ensureBoardTaskColumns` до rebuild; `model IS NULL` | PASS | v4-фикстура (без колонки `model`, `user_version=4`) → после открытия колонка есть, значения `NULL`; старый v4-тест `board.test.ts` зелёный |
| Идемпотентность: повторное открытие v6 не меняет данные | PASS | второй `openBoard` → `user_version` и данные не изменились |
| v6 без полей мини-стека: `PRAGMA table_info(board_tasks)` без `flow`/`stack_run` | PASS | `table_info` на v6 не содержит `flow`, `stack_run` |
| Read-only v5: `--board`/`--board-graph` не мигрируют, `user_version=5`, events не меняются | PASS | ручное smoke: `user_version` до/после = 5, `board_events` не изменилось, `.deus` не мигрирован |

## 3. Границы C4

- **C5/C6/C7 не начаты.** `BoardStatus` в `store.ts` пока без `awaiting_spec`
  (статус появится в C5); переходы/события `awaiting_spec` не добавлены.
  `--await-spec`/`--spec-ready` CLI-флагов нет.
- **`cli-board.test.ts` заменил литерал версии на `SCHEMA_VERSION`.** Не маскирует
  регрессию: v5-состояние покрыто `board.test.ts` (v5→v6) и ручным smoke
  (`user_version=5`); литерал не был acceptance-критерием.
- **`store.ts`** — единственный файл, изменивший схему (C4); `board.ts` —
  `toTask`/`toTaskRecord` без дефолтов, `SELECT *` одинаково работает на v5
  (read-only) и v6.
- **PLAN.md:** C4 отмечена `[x] done`, C5–C9 — без отметок; SPEC — `Status:
  accepted — phase 1`.

## 4. Замечания (non-blocking, не влияют на verdict)

1. **Комментарий `cli.ts:1440` устарел.** Упомян в плане как «закрыть в C5».
2. **`migrateBoardTasksV6` вызывается и на свежей БД.** Избыточно, но безвредно:
   fresh-БД создаётся по `SCHEMA` v6, версия 6 → rebuild не запускается
   (no-op по версии), или пересобирает пустую таблицу.
3. **Нет CLI-теста «`--board-graph` на v5 не мигрирует».** Read-only v5
   проверен для `--board` и ручным smoke; отдельного CLI-теста для
   `--board-graph` нет.
4. **Fault-injection отката миграции не проверялся.** Транзакция `BEGIN IMMEDIATE`
   откатывает по коду, но симуляция ошибки внутри rebuild не написана.

## 5. Что не проверено и почему

- **Конкурентная миграция** (два процесса одновременно открывают v5-БД).
  Транзакция `BEGIN IMMEDIATE` должна сериализовать, но отдельного теста нет.
- **IO-ошибка при миграции** (disk full / EBUSY) — откат транзакции проверен
  только по коду.
- **v3→v6** (прямой переход со схемы v3). Тесты покрывают v4→v6 и v5→v6;
  путь v3→v6 не проверялся отдельно.
- **Baseline-diff SPEC/PLAN** — файлы untracked, git-диффа против baseline нет;
  проверено только текущее состояние (C4 `[x]`, C5+ `[ ]`).
- **Платный/live прогон** — запрещён условиями проверки; C4 не добавляет
  переходов, поэтому платная модель не нужна.

## Итог

C4 соответствует карточке: схема v6 с `awaiting_spec` в CHECK, миграция
идемпотентна, индексы сохранены, read-only v5 не мигрирует, в v6 нет полей
мини-стека. C5+ не затронуты. Defect class: **none**.
