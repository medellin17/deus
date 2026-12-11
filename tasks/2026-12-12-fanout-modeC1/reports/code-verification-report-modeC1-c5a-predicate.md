# Verification — C5a fan-out C1, предикат partial-набора (plan-board-guard.ts)

VERDICT: pass
Defect class: none

Угол проверки: только предикат `findPartialPlanSets`/`detectPartialPlanSet`
(PLAN §1.9 + карточка C5a, PLAN.md:893-1003) и его доказательная база.
SPEC §4.8/§8 — crash-окно: partial `--team-run` не исполняет до claim.
Код/конфиги не правились; пробы — `/tmp/opencode/probe-c5a-predicate.mts`.

## Проходы

- **F (соответствие плану):** реализация соответствует §1.9 и карточке C5a.
- **G (регрессии):** `board-ready.ts`/`board.ts` без диффа; guard вызывается
  одной точкой в `team.ts` после lock+recovery, до `worktreeStatus`;
  регрессионный набор 289/289 зелён, ожидания не менялись.
- **H (качество):** guard не пишет доску, не бросает (shell fail-closed),
  `team.ts` не импортирует (импорты: board, board-ready, plan-board-core,
  plan-board); дублей taskId в mapping отсекает `parseMapping`
  (plan-board-core.ts:362) → битый файл = problem.

## Таблица проверок

| Команда | Exit | Число / хвост |
|---|---|---|
| `node --import tsx --test src/__tests__/v2/plan-board-guard.test.ts` | 0 | 14/14 pass (10 pure + 4 integration), suites 2, fail 0 |
| `node --import tsx --test src/__tests__/v2/team.test.ts src/__tests__/v2/cli-team.test.ts src/__tests__/v2/board-graph.test.ts` | 0 | 289/289 pass, suites 35, fail 0 (~47s) |
| `npm run typecheck` | 0 | `tsc --noEmit`, ошибок нет |
| `node --import tsx /tmp/opencode/probe-c5a-predicate.mts` (своя проба) | 0 | `ALL_PROBES_PASS 18 groups` |
| `git diff src/v2/team.ts` | 0 | только import + 7 строк вызова после recovery, до `worktreeStatus` |

Первая версия пробы падала на собственной постановке (чужой corrupt без
своего mapping = законный `no_mapping`); постановка исправлена, код не трогался.

## Карта DoD (§1.9/C5a) ↔ evidence

| Пункт правила | Evidence |
|---|---|
| Группа = session-marker по hash16 (`parseMarker`, только 1-я строка) | код guard:70-77; проба: non-marker/`stack`/`stack_strict`/маркер не с 1-й строки игнорируются |
| Live = backlog/claimed/running/review/blocked/awaiting_spec | `LIVE_STATUSES` guard:44 = `BoardStatus` board.ts:14-22 минус done/cancelled; проба: все 6 live без mapping → finding |
| Нет mapping → `no_mapping`, сообщение с hash16 + `--board-from-plan` | guard-тест 1; проба 1 |
| Полный mapping → accept (порядок неважен) | guard-тест 2; проба: reversed order |
| Cancelled-предшественники того же hash16 + новый набор == mapping → accept | guard-тест 3; проба 3 |
| Mapping со старыми cancelled id → `incomplete_mapping` (extra) | проба 3b |
| done+backlog полный → accept | guard-тест 4; проба 4 |
| Cancel одной задачи полного набора → `incomplete_mapping` (сравнение без cancelled) | guard-тест 6; проба 5 |
| Закрытые группы (все done / все cancelled / смесь) игнорируются + `ignoredDeadGroups` | guard-тест 7; проба 6 (даже с совпавшим corrupt problem) |
| Битый mapping совпавшей группы → `invalid_mapping`; чужой → не блокирует; >1 по префиксу → `invalid_mapping`; corrupt+valid → `invalid_mapping` | guard-тест 8; пробы 7a-7d + shell с реальными файлами на диске (чужая битая → `no_mapping` своей группы, совпавшая битая → `invalid_mapping`) |
| done в live-группе → `doneMarkerIds` + remedy «новая команда» в сообщении | guard-тест 9; проба 11 (message: hash16, ids, `--board-from-plan`, ветка C1, «новая команда») |
| Non-marker и чужая команда игнорируются (shell фильтрует по teamId) | guard-тест 10; проба 10, 11 |
| Две группы: одна полная, одна partial → ровно 1 finding нужного hash | проба 9 |
| Shell fail-closed: чтение упало → отказ, не throw и не silent pass | guard:183-190; проба 12 («db gone» в detail, reason `invalid_mapping`) |
| Точка вызова: после `acquireProjectLock` + recovery, до `worktreeStatus`/baseline/claim; `--resume` не обходит | team.ts:2894,2907-2948,2954-2959; guard-тесты integration 13-16 (0 вызовов executor, статусы неизменны, stale-lock не маскирует, recovery снимает, resume отказывает) |
| Модуль не импортирует `team.ts`, сам не бросает, не пишет | импорты guard:1-4; plan-board.ts team.ts не импортирует; кода записи в guard нет |
| Ready-предикат/`--board-graph`/`planTeamTasks` не меняются | `git diff board-ready.ts board.ts` пуст; board-graph в наборе 289/289 |

## Наблюдения вне контракта (не дефект C5a)

- Неизвестный статус задачи в одиночку: проба показала `ignoredDeadGroups`
  (findings=0). Через Board API недостижимо: `BoardStatus` — закрытый union
  из 8 значений (board.ts:14-22), а live-множество guard дословно совпадает
  с перечислением §1.9. Смесь неизвестного статуса с live fail-closed
  (unknown входит в сравниваемое множество как не-cancelled). Фиксирую как
  остаточный риск ручной правки БД, а не дефект предиката по PLAN §1.9.
- Stem≠planHash в файле mapping: problem пишется под stem; если префикс
  planHash совпал с живой группой, а stem — нет, вердикт будет
  `no_mapping` вместо `invalid_mapping`. Отказ в обоих случаях (fail-closed
  сохранён), расходится только метка причины. На диске этот кейс пробой не
  гонялся — отмечен по чтению `readTeamMappings` (plan-board.ts:113-120).

## Не проверено

- Интеграционная проводка в `team.ts` — только чтением диффа (полная
  интеграция — угол соседних верификаторов; guard-тесты integration при
  этом прогнаны и зелёны).
- Документация `partial_set` в docs/invariants — нет (grep пуст); в файлы
  карточки C5a docs не входят (close-фаза, PLAN:1186,1198).
