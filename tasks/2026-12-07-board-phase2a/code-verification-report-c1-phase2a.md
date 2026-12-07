# Code verification — C1 phase 2a (schema v7: `flow`, `stack_run`, миграции, read-only v6)

> Task: `2026-12-07-board-phase2` / C1
> Baseline: HEAD `9e1a07c` + рабочие правки C1
> Дата проверки: 2026-12-07
> Проверяющий: verifier (независимо; код/тесты/SPEC/PLAN не правились)

## Verdict

**pass**

Defect class: none

C1 реализована в границах карточки: `SCHEMA_VERSION=7`, `flow`/`stack_run` в
`SCHEMA` и rebuild-миграции, v4/v5→v7 через v6, fresh DB без rebuild,
идемпотентность, read-only v6, `version>7` — ошибка. C2+ не начаты.
Полный `npm test` и `npm run typecheck` зелёные. Найдены только замечания к
полноте тестов/evidence, не к поведению.

## Изменённые файлы

`git status --short` (exit 0):

```text
 M src/__tests__/v2/board.test.ts
 M src/v2/board.ts
 M src/v2/store.ts
?? PLAN.md
?? SPEC.md
```

`git diff --stat`: 3 файла, +441/−15 (`board.test.ts` +342/−13, `board.ts`
+11/−0, `store.ts` +88/−2). `cli.ts`, `team.ts`, README и схемы других таблиц
не тронуты. Ожидаемый scope C1.

## Выполненные проверки

| # | Команда | Exit | Результат |
|---|---|---|---|
| 1 | `npm run typecheck` | 0 | `tsc --noEmit`, ошибок нет |
| 2 | `node --import tsx --test src/__tests__/v2/board.test.ts src/__tests__/v2/cli-board.test.ts src/__tests__/v2/wake.test.ts` | 0 | `tests 156 / pass 156 / fail 0` |
| 3 | `node --import tsx --test src/__tests__/v2/board.test.ts` | 0 | `tests 53 / pass 53 / fail 0` |
| 4 | `node --import tsx --test src/__tests__/v2/cli-board.test.ts` | 0 | `tests 47 / pass 47 / fail 0` |
| 5 | `node --import tsx --test src/__tests__/v2/wake.test.ts` | 0 | `tests 56 / pass 56 / fail 0` |
| 6 | `npm test` (полный) | 0 | `tests 829 / suites 122 / pass 829 / fail 0`, `duration_ms 21621` |
| 7 | `git diff --check` | 0 | whitespace-ошибок нет |
| 8 | manual smoke v6→v7 (временная DB в `/tmp/opencode`) | 0 | см. ниже |
| 9 | manual smoke fresh v7 (временная DB) | 0 | `user_version=7`, partial index на месте |
| 10 | manual smoke `--board`/`--board-graph` на v6 | 0 | `board.db` sha256 не изменился, `user_version=6` |

Числа совпадают с заявленными исполнителем: board 53/53, cli-board 47/47,
wake 56/56; полный прогон 829/829.

## Acceptance C1 по пунктам

| Пункт | Статус | Evidence |
|---|---|---|
| Свежая DB сразу v7 | **PASS** | Smoke: `openBoard` на пустом каталоге → `PRAGMA user_version=7`, обе колонки есть, `idx_board_tasks_stack_run` создан. Тест `reopening a v7 board…` |
| `CHECK(flow IN ('session','stack','stack_strict'))`, `stack_run` nullable | **PASS** | Тест `migrates a v6 board to v7…`: вставка `flow='bogus'` → `/CHECK constraint failed/`; вставка `flow='stack_strict', stack_run=NULL` успешна; в `sqlite_master` CHECK присутствует (smoke `checkSqlHasFlow=true`) |
| Все старые строки `flow='session'`, `stack_run=NULL` | **PASS** | v4/v5/v6 тесты проверяют каждую строку; smoke: `flow='session'`, `stack_run=null` |
| v6→v7: строки, статусы, `model`, `attempt`, `execution_ref`, events, indexes | **PASS** | Тест `migrates a v6 board to v7 preserving rows, model, attempt, refs, events and indexes`: 3 строки, `attempt` сверен по каждой, `execution_ref=run-test/<id>`, events count не изменился, 5 индексов |
| v5→v7 и v4→v7 через v6 | **PASS** | Тесты `migrates a v5 board to v7…` и `migrates a v4 board through v6 to v7…`; v4-фикстура без `model`/`awaiting_spec`/v7-колонок |
| Идемпотентность повторного открытия | **PASS** | Тест `reopening a v7 board keeps the version and data unchanged`; read-only повторные открытия не меняют версию |
| Fresh DB: rebuild-count = 0 | **PASS** (косвенно) | Код читает `PRAGMA table_info` до v6/v7-веток и пропускает rebuild при наличии `flow`. Тест `does not rebuild a fresh v7 table during migration`: sentinel-строка `flow=stack, stack_run=run-sentinel` при `user_version=0` переживает открытие — rebuild бы её сбросил в `session/NULL`. Отдельного счётчика rebuild нет |
| Read-only v6 не мутирует | **PASS** | Тест `opens a v6 board readonly without migrating…`: `user_version=6`, колонок `flow`/`stack_run` нет, events не изменились. Manual smoke: sha256 `board.db` до/после `openBoard(readonly)` совпал (`96344f2e…`); CLI-smoke: `--board` и `--board-graph --json` — `board.db` sha256 `7a75ca83…` до/после совпал, `user_version=6` |
| `version > 7` — понятная ошибка, без миграции | **PASS** | Тест `rejects a newer schema version without migrating`: `/newer than this build/`, `user_version` остался 8, строка цела |
| `idx_board_tasks_stack_run` partial | **PASS** | `PRAGMA index_list` содержит индекс (v5/v6-тесты, fresh smoke); SQL: `CREATE INDEX idx_board_tasks_stack_run ON board_tasks(stack_run) WHERE stack_run IS NOT NULL` |
| Нет `spec_hash` / `phase` / `stack_status` | **PASS** | Тест v6→v7 проверяет отсутствие всех трёх; smoke `hasForbiddenColumns=[]` |
| Одна транзакция, forward-only | **PASS** | `migrate` обёрнут в `db.transaction(...).immediate()`; при ошибке `openStore` закрывает соединение и пробрасывает ошибку |

### Manual smoke (v6-фикстура)

Фикстура: v7-БД с 2 задачами (одна `model` + зависимость), затем down-migration
до v6. До/после:

```text
hashBefore = 96344f2e76c2ef5b09daa81225e0f52ffbece387179dc9e91d7be945e437ccc1
hashAfter  = 96344f2e76c2ef5b09daa81225e0f52ffbece387179dc9e91d7be945e437ccc1
readonlyVersion = 6
writableVersion = 7
hasFlowColumn = true, hasStackRunColumn = true
hasForbiddenColumns = []
indexes = idx_board_tasks_stack_run, lease, execution, assignee, team_status
row = { status: "backlog", model: "opencode-go/deepseek-v4.1-flash#low",
        attempt: 1, flow: "session", stack_run: null }
eventsBefore = 6, eventsAfter = 6
SMOKE OK (exit 0)
```

CLI read-only на отдельной v6-фикстуре: `--board` exit 0 (карточка
`awaiting_spec` видна), `--board-graph --json` exit 0, `user_version=6`, колонок
`flow`/`stack_run` нет, sha256 `board.db` не изменился. SQLite при чтении WAL
создаёт `board.db-shm`/`board.db-wal` (0 байт), но байты `board.db` и схема не
меняются — это поведение SQLite, не миграция.

## Границы 2a / регрессии

- **C2+ не начаты.** `grep -rn "attachStackRun|detachStackRun|setFlow|resetStack|recoverStack|card-checkpoint|card-stack|appliedUsageKeys" src` — 0 совпадений. Нет новых файлов; `git status` — только 3 файла C1. В `board.ts` diff — только optional `BoardTask.flow?`/`stackRun?`, `TaskRow.flow?`/`stack_run?`, маппинг в `toTask`; в `store.ts` — версия, колонки, `migrateBoardTasksV7`, ветка `migrate`. CLI/team не тронуты.
- **Phase-1 регрессия.** Полный `npm test` 829/829 exit 0. `flow=session` — default: `toTask` подставляет `"session"` при отсутствии колонки (v6 read-only) и читает значение v7; ready-предикат, `awaitSpec`/`specReady`, wake не изменены. Все старые строки получают `session/NULL`.
- **Контракты.** `BoardTask` получил только optional-поля — существующие конструкторы/сравнения не ломаются (typecheck + 829 тестов). `TaskRow` optional — read-only v6 безопасен.
- **Деградация миграции.** Ошибка → rollback транзакции, `openStore` закрывает DB и пробрасывает ошибку; forward-only, backup остаётся ручной процедурой (по плану C1, не автоматизируется).
- **Скрытое состояние.** Новых глобальных флагов/кэшей/второго writer нет. `Board` остаётся единственным писателем `board.db`; `flow`/`stack_run` пока никем не пишутся (C2).

## Найденные замечания (не блокируют pass)

1. **[Minor][test coverage]** Заявленный тест «read-only v6: `--board`/`--board-graph` не меняют `user_version`» реализован на уровне `openBoard(readonly)`, а не CLI-командой. Поведение CLI проверено вручную (см. smoke #10): обе команды идут через `openBoard(projectDir, {readonly:true})` (`cli.ts:1227`, `cli.ts:1319`), `board.db` не меняется. Для полного соответствия формулировке плана стоит добавить CLI-тест на v6-фикстуре в C10/C12.
2. **[Minor][evidence method]** «Fresh rebuild-count=0» доказано косвенно (sentinel-строка выживает), без инструментированного счётчика вызовов `migrateBoardTasksV6/V7`. Логика кода однозначна: `table_info` → `flow` есть → rebuild-ветки не выполняются.
3. **[Cosmetic]** `src/__tests__/v2/board.test.ts` заканчивается без завершающего перевода строки (`\ No newline at end of file`). `git diff --check` проходит.
4. **[Deferred, не дефект C1]** `src/v2/README.md:609` всё ещё описывает схему v6. По PLAN это C11; для C1 обновление документации не требуется, но docs delta остаётся открытой до C11.
5. **[Для C10]** На v6 `--board` печатает `approve:` для обычной session-карточки в `awaiting_spec`. Это phase-1 поведение (CLI не менялся); C10 должен ограничить `approve:`/`spec:`/`stack=` stack-карточками согласно SPEC §7.4/§11.6.

## Что не проверено и почему

- **Миграция реальной пользовательской `board.db`.** Не запускалась: запрещены изменения рабочего состояния; использованы только временные DB в `/tmp/opencode`. Backup не автоматизирован по плану.
- **Конкурентная миграция двумя процессами / WAL-нагрузка.** Не проверялась; вне C1 и вне запроса.
- **Live-CLI `--board-flow stack|stack_strict` → `invalid_input`.** Это C4/C5, не C1; CLI в C1 не менялся.
- **`--board` stack-рендер (`flow=`, `stack=`, `spec:`, `approve:` только для stack).** C10, не C1.
- **Точный rebuild-count.** Инструментария нет; см. замечание 2.

## Итог

C1 соответствует `SPEC.md` §3.4/§7.1/§10 и карточке C1 `PLAN.md`. Все
поведенческие acceptance-пункты C1 подтверждены выполненными командами:
typecheck 0, targeted 156/156, полный 829/829, `git diff --check` 0, manual
smoke v6→v7/read-only/fresh — exit 0. Scope creep и старт C2+ не обнаружены.
