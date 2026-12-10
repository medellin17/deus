# Code verification — C3 fanout-aggregate-verdict (2026-12-10)

VERDICT: pass
Defect class: none

Карточка: `PLAN.md` C3 (fanout-aggregate-verdict), SPEC §4.4–4.6, §8.2,
PLAN §1.2 (инварианты 4–5), §1.3 (граница P1), §1.6 (бюджет сложности).
Проверено лично: код, тесты, typecheck, полный suite, git-состояние, mtime,
бюджет файла. Live/paid не запускались (запрещено условиями).

## Команды

| Команда | Exit | Ключевое число | Хвост вывода |
|---|---|---|---|
| `node --import tsx --test src/__tests__/v2/fanout.test.ts` | 0 | tests 27, pass 27, fail 0, suites 2 | `ℹ tests 27 / ℹ pass 27 / ℹ fail 0 / duration_ms 92.30` |
| `npm run typecheck` | 0 | `tsc --noEmit`, 0 ошибок | пусто (успех) |
| `npm test` | 0 | tests 1205, pass 1205, fail 0, suites 165 | `ℹ tests 1205 / ℹ pass 1205 / ℹ fail 0 / duration_ms 38692` |
| `node --import tsx --test src/__tests__/v2/config.test.ts` (регресс C1) | 0 | tests 21, pass 21, fail 0 | `ℹ tests 21 / ℹ pass 21 / ℹ fail 0` |

Числа implementer'а (27/27, typecheck 0, 1205/1205) воспроизведены лично.
C2-подмножество `planFanout` (11 тестов) внутри 27 — зелёное; C1 `config.test.ts`
21/21 — зелёное. Полный suite 1205/1205 подтверждает отсутствие регрессий.

## Реально изменённые файлы (git)

- `src/v2/fanout.ts` — **untracked** (новый; создан C2-базой, дополнен C3), 273 строки.
- `src/__tests__/v2/fanout.test.ts` — **untracked**, 346 строк, 27 тестов (11 C2 + 16 C3).
- `PLAN.md` — untracked, добавлена отметка `Status: done` в C3.
- `git diff --name-only`: `src/v2/config.ts`, `src/__tests__/v2/config.test.ts` — это
  C1/C2, mtime 16:58:40 / 16:59:01, **до** C3-правок (fanout.ts 17:14:34,
  fanout.test.ts 17:15:04). C3 эти файлы не трогал.
- `package.json`/lock — не менялись.

## Карта DoD/acceptance ↔ evidence

### SPEC §4.4 — полная таблица fan-in (каждая строка — отдельный тест)

| Строка §4.4 | Код | Отдельный тест |
|---|---|---|
| все `pass` → `pass/none` | `fanout.ts:227-229` | `fanout.test.ts:141` |
| любой `blocked` → `blocked` + precedence | `fanout.ts:222,248-272` | `:153`, `:161` |
| любой `changes_requested` (нет blocked) → `changes_requested` + precedence | `fanout.ts:231-246` | `:172` |
| любой `failed` узел → фаза `failed` (fail-closed) | `fanout.ts:209-216` | `:184`, `:189`, `:197` |
| неполное покрытие → `blocked(environment)` | `fanout.ts:248-261` | `:205`, `:222`, `:233`, `:321` |

### SPEC §4.5 — precedence + нормализация

| Правило | Код | Тест |
|---|---|---|
| `spec > environment > plan > code` (`DEFECT_STRENGTH`) | `fanout.ts:119-125` | `:244` (4 кейса §8.2) |
| `blocked` берёт сильнейший defect, включая changes-узлы | `fanout.ts:248-254` | `:244` |
| `blocked+plan` → `code` + точная строка нормализации | `fanout.ts:263-271` (`:127-128`) | `:284` (точное совпадение строки) |
| `changes_requested+plan` НЕ нормализуется | `fanout.ts:231-246` | `:296` |

Строка нормализации побайтово: `fanout: aggregate defect plan normalized to code
(blocked cannot carry plan)` — совпадает с SPEC §4.5 и тестом `:137-138`.

### SPEC §8.2 — precedence-примеры

| Пример | Ожидание | Тест |
|---|---|---|
| `blocked(code)+changes(spec)` | `blocked(spec)` | `:244` кейс 1 |
| `blocked(environment)+changes(plan)` | `blocked(environment)` | `:244` кейс 2 |
| `changes(code)+changes(plan)` | `changes(plan)` | `:244` кейс 3 |
| `blocked(code)+changes(plan)` | `blocked(code)` + normalization | `:244` кейс 4, `:284` |

### SPEC §4.6 — покрытие

| Правило | Код | Тест |
|---|---|---|
| `area`: ровно один узел на область + не `blocked(environment)` | `fanout.ts:145-159` | `:205`, `:222`, `:233` |
| дырка → `blocked(environment)` даже при всех `pass` | `fanout.ts:255-261` | `:222`, `:321` |
| `CoverageGap {area, node, reason}`, детерминированная сортировка/дедуп | `fanout.ts:96-102,182-196` | `:205`, `:222`, `:233` |
| `angle`: union focus = pool; непроверенные углы blocked-узла → gap | `fanout.ts:160-180` | `:307`, `:321` |

### Детерминизм и границы

| Требование | Код | Тест |
|---|---|---|
| независимость от порядка узлов (sort по `index`; gap dedup/sort) | `fanout.ts:207,182-196` | `:331` |
| решение НЕ строит findings/evidence/text (это C4) | тип `FanoutAggregateDecision` — только `name/defect/uncovered/normalization`` | `:145` (deepEqual без findings) |
| нет ветвлений по строковым именам фаз, `partition` явно | `fanout.ts:145,160`; `phase` только поле, не читается | grep: `phase` в логике отсутствует |

## Чистота / границы P1 / бюджет

- Импорты `fanout.ts`: `FanoutInputError` (value, `config.ts` — разрешено
  «при необходимости») и `type { Verdict, VerdictDefect, VerdictName }`
  (`verdict.ts`). `stack.ts` не импортируется.
- grep `crypto|child_process|exec|fs\.|node:fs|stack\.ts|git` — совпадений в
  коде нет (единственный хит — слово «execution» в комментарии).
- `config.ts` не импортирует `fanout.ts` → цикла нет; в `config.ts` нет
  top-level I/O (fs только внутри `loadConfig`/`loadPackage`-функций).
- `invalidFanout` — ровно 2 копии: `config.ts:205`, `fanout.ts:10`. Не
  размножен сверх известного из C2.
- C4-поверхность отсутствует: нет `aggregateFanout`, `parseVerdict`,
  `.findings`, `.evidence`, `aggregateHash`, `text`.
- Бюджет: `wc -l src/v2/fanout.ts` = **273** ≤ ~350.

## Наблюдения (не дефекты, non-blocking)

1. Тест `:197` «ranks a failed node above a coverage gap» фактически не создаёт
   дырку: failed-узел владеет областью `b`, поэтому holders=1. Поведение всё
   равно корректно (failed возвращается до расчёта покрытия; ранний return на
   `:209-216` гарантирует «failed сильнее дырки»). Тест слабее названия —
   можно усилить в C4/C7, но C3 не дефект.
2. `phase` присутствует во входе, но не читается — прямое выполнение требования
   «не ветвиться по фазе»; задокументировано `:88`.
3. Комбинация `blocked(spec)` + дырка покрытия разрешается в `spec`
   (`spec > environment` по §4.5). SPEC этот угол явно не задаёт; решение
   согласовано с precedence, в C3 не тестируется (вне scope карточки).

## Что не удалось проверить

- `parseVerdict`-прохождение aggregate и findings/evidence/hash — это C4, не
  C3; в C3 такие проверки не входят (решение не строит этих полей).
- Live/paid прогоны не запускались по условию задачи.

## Вердикт

VERDICT: pass. Defect class: none. Код соответствует PLAN C3 и SPEC §4.4–4.6/
§8.2; регрессий нет (полный suite 1205/1205, C1 21/21, C2 11/11). **Можно
переходить к C4.**
