# Verification: fan-out C1, карточка C3 (plan-board-core.ts)

VERDICT: fail
Defect class: code

## Проверки (команда → exit → число)

| Команда | Exit | Результат |
|---|---|---|
| `node --import tsx --test src/__tests__/v2/plan-board-core.test.ts` | 0 | tests 10, pass 10, fail 0 (×2 прогона) |
| `npm run typecheck` (`tsc --noEmit`, весь `src/**`) | 0 | ошибок нет |
| `node --import tsx /tmp/opencode/probe-c3.ts` (независимые пробы, 36 assert) | 0 | 36/36 assert PASS; edge-пробы planFile — см. дефект |
| Импорты модуля (grep/read :1-3) | — | только `node:crypto` + type-only `stack-plan.ts`; fs/Board нет |
| `git status --short` | — | C3: ровно 2 новых файла (`src/v2/plan-board-core.ts`, тест); остальные — принятые C1/C2 (6 файлов) + SPEC/PLAN задачи |

## Карта DoD карточки C3 ↔ evidence

| Пункт | Evidence | Итог |
|---|---|---|
| Слои `1+max(dep)` | тест «computes layers…»; проба P0/A0/B1 | PASS |
| `filesOverlap`: undefined→true | тест; пробы 11–14 (обе стороны, одна сторона в layout→serial) | PASS |
| Предок/потомок по сегментам; string-prefix ≠ overlap (`src/v2` vs `src/v22/…`→false) | тест; пробы 5–10 (в т.ч. `./`, `\`) | PASS |
| Кросс-слоевой контрпример P/A/B: ребро B→A, effective=[P,A] | тест «serializes unordered…across layers»; пробы 1–3 | PASS |
| Непересекающиеся → параллель (нет рёбер) | тест; проба | PASS |
| Упорядоченные пары (прямая+транзитивная) → нет serial; effective в порядке плана без дублей | тест; пробы 15–17 (declared [c,a]→effective [a,c]) | PASS |
| Ацикличность/детерминизм/без дублей/self-edge | тест (Kahn); пробы 18–20 | PASS |
| `resolveCardKind ?? exploratory` сквозь marker и mapping round-trip | тест; пробы 21–29 | PASS |
| `buildCardTask`: marker первой строкой, What/How/Checks/Files/Kind/deps/Degradation/Rollback, priority убывает, детерминирован | тест; пробы 28–29 | PASS |
| `planHashOf` = sha256 точных байтов; mapping deterministic round-trip | тест; проба 23 | PASS |
| `parseMapping` отказы: version≠1, пустой tasks, чужой teamId, taskId без `bt-`, cardId пуст, `planHash≠expected` | тест «rejects malformed…»; пробы 30–35 | PASS |
| `parseMapping`: hash ≠ имени (SPEC/PLAN §1.4 п.12; карточка: «hash ≠ имени») | 64hex-имя: тест + проба 36 PASS. **Не-64hex имя / поле planFile: FAIL (ниже)** | **FAIL** |
| Модуль чистый (без fs/Board/времени); контракт экспортов = карточке | read :1-3; все экспорты карточки на месте, лишних нет | PASS |

## Дефект (единственный, minor): `expected.planFile` — самодеятельная полумягкая семантика

Интерпретация «`expected.planFile` = имя mapping-файла, его stem обязан совпасть с
`planHash`» сама по себе соответствует §1.4 пп.1/12 (mapping = `<planHash>.json`,
«planHash совпадает с именем файла») — это не выдумка. Но реализация
(`plan-board-core.ts:323-326`) проверяет stem **только если он 64hex**; комментарий
(:275-277) при этом утверждает безусловное «must». Пробы:

- `expected.planFile="something-else.json"` → **ACCEPTED** (stem не 64hex — проверка пропущена)
- `expected.planFile="plan.json"` → ACCEPTED (тот же пропуск)
- `mapping.planFile="evil.json"` при `expected.planFile="plan.json"` → ACCEPTED (поле не сверяется)

Т.е. ни строгому прочтению §1.4 п.12 («строго»), ни альтернативному (source-имя →
сверка поля `mapping.planFile`) код полностью не соответствует: он реализует третью,
придуманную исполнителем семантику. Для C4 это ловушка именования: везде в PLAN
`planFile` = исходный plan.json, а здесь — mapping-имя. Фикс на выбор: безусловный
reject при stem≠planHash или не-64hex stem (+ переименовать/уточнить в комментарии и
заметке для C4, добавить тест), либо source-семантика со сверкой поля mapping.

## Что не удалось проверить

- Интеграцию C4 (`readTeamMappings`, pass mapping-имени) — C4 ещё не реализован; у модуля пока нет прод-вызывающих (grep: только тест) → регрессионная поверхность нулевая, `typecheck` всего `src` зелён.
- Полный `npm test` — не входил в проверки карточки C3 (C1/C2 приняты ранее, их дифф не перепроверялся).
