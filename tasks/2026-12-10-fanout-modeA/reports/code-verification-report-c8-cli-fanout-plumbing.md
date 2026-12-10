## VERDICT: pass

Defect class: none

Все заявленные числа подтверждены личными прогонами. Блокеров нет. Есть только неблокирующие наблюдения (ниже).

## Команды (прогнаны лично)

| # | Команда | Exit | Ключевое число |
|---|---|---|---|
| 1 | `node --import tsx --test src/__tests__/v2/fanout.test.ts` | 0 | tests 45, pass 45, fail 0, suites 5 |
| 2 | `node --import tsx --test --test-name-pattern "fanout" src/__tests__/v2/stack.test.ts` | 0 | tests 46, pass 46, fail 0, suites 2 |
| 3 | `node --import tsx --test src/__tests__/v2/stack.test.ts` | 0 | tests 120, pass 120, fail 0, suites 13 |
| 4 | `node --import tsx --test src/__tests__/v2/cli-stack.test.ts` | 0 | tests 10, pass 10, fail 0, suites 1 |
| 5 | `npm run typecheck` | 0 | пусто, 0 ошибок |
| 6 | `npm test` | 0 | tests 1269, pass 1269, fail 0, suites 170 |
| 7 | `wc -l src/v2/fanout.ts` | 0 | **803** |

Дополнительно: `config.test.ts` 21/21, `card-stack.test.ts` 82/82, точечный прогон 4 C8-тестов (config→runStack, progress, blocked aggregate, summary after rework) — 4/4.

## Карта DoD/acceptance ↔ evidence

| Пункт C8 / SPEC | Код | Тест |
|---|---|---|
| `config.fanout` → `runStack` (вкл. resume) | `cli.ts:2769` (single call, resume в options), рекурсии `...options` | `stack.test.ts:2647`; resume с fanout — C7 тест 3200 |
| Точные progress-строки SPEC §4.11 plan_review | `fanout.ts:668-682` (`plan review node i/N — …`) | `fanout.test.ts:684` |
| Точные строки verify с card id | `phaseLabel` + node index | `fanout.test.ts:715` |
| `printStackProgress` печатает через `formatFanoutProgress` | `cli.ts:955-960` | `stack.test.ts:2685` (события onProgress) |
| `run.md`: блок из активного `fanout` + всех `lastFanout` | `pipeline.ts` (3 строки после Plan, до Steps), `fanout.ts:742-779` | `2685`, `3955` |
| Схема `index|focus|verdict|defect|cost|model` + aggregate | `renderFanoutRunSummary` | `fanout.test.ts:782`, `stack.test.ts:2768` |
| Dedupe `(phase,card)`, приоритет активного | `seen` по ключу, active первым | `fanout.test.ts:804`; integration блокировки `2878` |
| Blocked → ровно одна таблица (R12) | сводка на blocked не пишется (`stack.ts:1685-1717`, `keepBlocked`) | `2878`, `2909`, unit `840` |
| M5: после `pass` (манифест очищен) сводка в run.md | `lastFanout` + рендер | `2647` |
| R11: после rework — последняя сводка; verify-rework — обе фазы | `res` Фильтр по `(phase,card)` | `2837`, `3910`, `3955` |
| Exit codes не меняются | `stackExitCode` не тронут | `cli-stack.test.ts:56-62`, 10/10 |
| P7: `pipeline.ts` — только рендер | diff: import + 3 строки в `writeRunSummary` | `npm test` (run.md тесты) |
| P2 generation 3/4 в тесте после rework | счётчик `fanoutGeneration++` на новый манифест | `3955`: `implementsOne=2`, `verifyOneWaves=6`, `verify card-one generation 3`, `verify card-two generation 4` — тест не вакуумный |
| n=1 без fan-out-блока | `render(undefined, []) → []` | `fanout.test.ts:778`; старые тесты не менялись |

## Изменённые файлы (факт, working tree)

`src/v2/fanout.ts` (untracked, 803), `src/__tests__/v2/fanout.test.ts` (untracked), `src/v2/stack.ts`, `src/v2/cli.ts`, `src/v2/pipeline.ts`, `src/__tests__/v2/stack.test.ts` (+1726, весь прирост в конце — старые ожидания не правились), плюс `PLAN.md`/`SPEC.md` (untracked). `src/v2/config.ts` и `config.test.ts` — C1, C8 их не трогал. `package.json`/lock — без изменений. `.only/.skip`/debug-мусора в C8-коде нет; в `fanout.ts`/`stack.ts`/`pipeline.ts` нет `console.*`.

## Вердикт по правкам тестов

1. **«Обе фазы после rework» — не вакуумный.** Счётчик `verifyOneWaves` реально исполняет `changes_requested → implement (2) → re-verify pass` (6 node-сессий), генерации 3/4 обоснованы P2. Подтверждено.
2. **Blocked-тест → `spec`** — коррекция, не ослабление: helper `review()` при `blocked` по умолчанию даёт defect `spec`, а `"environment"` передан как текст `problem`. Ассерты на blocked-роутинг сохранены; environment-путь покрыт отдельным verify-тестом 3872 и unit-тестом precedence.
3. Правка только рендера `pipeline.ts` — подтверждена диффом.

## Наблюдения (не блокеры)

- **Бюджет `fanout.ts`:** 803 против PLAN §1.6 «≤ ~350». Это план-эвристика, не SPEC-критерий; карточки сами предписывают этот состав модуля. Рекомендация: в C10/follow-up либо обновить §1.6 с обоснованием, либо вынести `formatFanoutProgress`/`renderFanoutRunSummary` в отдельный `fanout-report.ts` (импорт типов из `fanout.ts`, цикла не будет).
- **Blocked-run таблица:** активный манифест хранит только `index/focus/state`, поэтому в fan-out таблице blocked-прогона verdict/defect/cost/model узлов = `—`; сами вердикты видны в штатной таблице Steps (stepId/verdict). Схема §4.11 соблюдена, но при желании можно обогащать из `state.steps` в follow-up.
- **Baseline-числа** (117 stack / 43 pattern / 1259 suite) независимо не воспроизводимы — pre-C8 не закоммичен; подтверждаются текущими абсолютными числами и Status-строками C5–C7, противоречий нет.
- `cli-stack.test.ts` указан в Files, но не изменён — нарушения нет: exit codes уже покрыты существующими тестами.

## Не выполнено

- Durable-копия `.context/code-verification-report-c8-cli-fanout-plumbing.md` **не создана** (лимит шагов). Канонический `code-verification-report.md` не трогал.
- Независимый прогон pre-C8 baseline для сверки дельт (117/43/1259) — только по Status-строкам плана.

## Рекомендация

**К C9 можно переходить** — C8 соответствует PLAN/SPEC по всем проверенным acceptance-пунктам; наблюдения вынести в C10/follow-up. Если нужен durable-отчёт — записать содержимое этого вердикта в указанный файл следующим шагом.
