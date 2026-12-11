# Verification (r2, повторная независимая): fan-out C1, карточка C3 (plan-board-core.ts)

VERDICT: pass
Defect class: none

## Проверки (команда → exit → число)

| Команда | Exit | Результат |
|---|---|---|
| `node --import tsx --test src/__tests__/v2/plan-board-core.test.ts` | 0 | tests 10, suites 1, pass 10, fail 0, skipped 0 |
| `npm run typecheck` (`tsc --noEmit`, весь `src/**`) | 0 | ошибок нет |
| `node --import tsx /tmp/opencode/probe-c3-r2.ts` (независимые пробы, 27 assert) | 0 | 27/27 PASS («ALL 27 PROBES PASS») |
| `git status --short` / `git diff --name-only` | 0 | C3: ровно 2 новых файла (`src/v2/plan-board-core.ts`, `src/__tests__/v2/plan-board-core.test.ts`, untracked); модифицированы только принятые C1/C2 (6 файлов: config/stack/ss stack-plan + их тесты); остальное новое — SPEC.md/PLAN.md задачи. Scope creep вне C3 не выявлен |
| `grep plan-board-core src/` | — | единственный потребитель — `plan-board-core.test.ts:16`; прод-вызывающих пока нет (C4 не реализован) → регрессионная поверхность нулевая |

## Прошлый дефект (отдельный статус): FIXED / CLOSED

Прошлый FAIL (`code`, `.context/code-verification-report-modeC1-c3.md`): полумягкая
stem-семантика `expected.planFile` пропускала `something-else.json`/`evil.json`.
Rework принят как один из двух предложенных тогда вариантов (source-семантика):
`parseMapping` (`plan-board-core.ts:311-315`) строго сверяет
`mapping.planFile === expected.planFile`; stem-проверки в парсере нет, ответственность
за имя mapping-файла передана читателю в C4 (комментарий :273-279, сверка с PLAN
C4 `readTeamMappings`: только `^[0-9a-f]{64}\.json$`, hash64 в `problems`).

| Проба (независимый прогон r2) | Ожидание | Факт |
|---|---|---|
| `mapping.planFile="evil.json"`, expected `"plan.json"` | reject | REJECT — `mapping.planFile evil.json does not match expected plan file plan.json` |
| `mapping.planFile="something-else.json"`, expected `"plan.json"` | reject | REJECT (проба 2) |
| `mapping.planFile="plan.json"`, expected `"plan.json"` | accept | ACCEPT (проба 3) |
| обе стороны `"something-else.json"` | accept только по равенству полей | ACCEPT (проба 4 — equality, не stem-skip) |
| `mapping.planFile="plan.json"`, expected `"something-else.json"` | reject | REJECT (проба 5) |

Тесты карточки покрывают обе стороны mismatch («field-mismatch»,
`plan-board-core.test.ts:283-289`). Проба 6 специально зафиксировала границу
делегирования: равные `planFile=<otherhash>.json` с обеих сторон парсер принимает —
stem≠planHash здесь сознательно не проверяется, это долг читателя C4 (см. «не проверено»).

## Карта DoD карточки C3 ↔ evidence

| Пункт | Evidence | Итог |
|---|---|---|
| Слои `1+max(dep)` | тест «computes layers…»; пробы 15–16 | PASS |
| `filesOverlap`: undefined→true (fail-closed в serial) | тест; проба 20 | PASS |
| Предок/потомок по сегментам; string-prefix ≠ overlap | тест; пробы 17–19 (`src/v2` vs `src/v22/…` → false) | PASS |
| Кросс-слоевой P/A/B: ребро B→A, effective=[P,A] | тест «serializes unordered…across layers»; проба 15 | PASS |
| Непересекающиеся → параллель (нет рёбер) | тест; пробы 16, 26 | PASS |
| Упорядоченные пары (прямая+транзитивная) → нет serial | тест; проба 25 | PASS |
| Ацикличность/детерминизм/без дублей/self-edge | тест (Kahn); проба 27 | PASS |
| `resolveCardKind ?? exploratory` сквозь marker и mapping round-trip | тест; пробы 21–24 | PASS |
| `buildCardTask`: marker первой строкой, What/How/Checks/Files/Kind/deps/Degradation/Rollback, priority убывает, детерминирован | тест; пробы 22–23 (частично, остальное — тест карточки) | PASS |
| `planHashOf` = sha256 точных байтов; mapping deterministic round-trip | тест; проба 14 | PASS |
| `parseMapping` отказы: version≠1, пустой tasks, чужой teamId, planHash≠expected, taskId без `bt-`, пустой cardId, битый JSON | тест «rejects malformed…»; пробы 7–13 | PASS |
| `parseMapping.planFile`: строгая сверка поля с expected (source-семантика; прошлый дефект) | пробы 1–5 выше; тест :283-289 | FIXED |
| Модуль чистый: импорты только `node:crypto` + type-only `stack-plan.ts` (:1-3); без fs/Board/глобального состояния (`Date.parse` — только валидация строки поля) | read; grep | PASS |
| Контракт экспортов = карточке, лишних нет | read модуля vs PLAN 556-592 | PASS |

Проходы F/G/H: F — соответствие плану: расхождений не выявлено. G — регрессии:
не выявлено (нет прод-вызывающих; `typecheck` всего `src` зелён, контракты изменённых
C1/C2 файлов не тронуты). H — безопасность/ошибки: не выявлено (strict parse:
unknown-field reject :296-298/:351-353, non-empty/формат-валидации полей;
ошибки `filesOverlap` только в безопасную сторону `true`).

## Что не удалось проверить

- Интеграцию C4 (`readTeamMappings`): проверка имени mapping-файла `<planHash>.json`
  (stem == planHash, листинг только `^[0-9a-f]{64}\.json$`) теперь долг оболочки C4 —
  C4 ещё не реализован, поэтому этот кусок §1.4 п.12 в C3 закрыт только передачей
  ответственности (комментарий :277-279), а не кодом. Проба 6 это демонстрирует.
  Верификация C4 обязана это проверить.
- Полный `npm test` — не входит в проверки карточки C3 (C1/C2 приняты ранее, их
  дифф заново не перепроверялся; `typecheck` всего `src` при этом зелён).
