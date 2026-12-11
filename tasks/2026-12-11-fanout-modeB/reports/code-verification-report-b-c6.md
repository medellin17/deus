# Code verification — C6 fan-out B (DoD-фикстура) vs PLAN C6 / SPEC §8.2, §8.5

VERDICT: pass
Defect class: none

Объект: только 3 теста C6 в `src/__tests__/v2/stack.test.ts:5933-6066`
(сегмент `runStack plan fanout mode B`). Продакшн C1–C5 не вердиктится —
упражняется фикстурой как есть (ограничение задачи).

## Таблица проверок (запущено верификатором лично)

| # | Команда | Exit | Ключевой результат / хвост |
|---|---|---|---|
| 1 | `node --import tsx --test --test-name-pattern="runs the full best-of-N fixture through plan_review with fake sessions\|picks the same winner for three shuffled completion orders\|fails before writing the plan when SPEC.md changes during the wave" src/__tests__/v2/stack.test.ts` | 0 | `tests 3, pass 3, fail 0`; все 3 теста C6 ✔ (126ms suit) |
| 2a | фильтр только shuffle-теста, повтор 1 | 0 | `pass 1, fail 0` (103ms) |
| 2b | фильтр только shuffle-теста, повтор 2 | 0 | `pass 1, fail 0` (105ms) — флейка нет (shuffle дополнительно прошёл в прогонах 1 и 3) |
| 3 | `node --import tsx --test src/__tests__/v2/stack.test.ts` (полный файл) | 0 | `tests 162, suites 15, pass 162, fail 0`, duration ~9.7s |
| 4 | `npm run typecheck` (`tsc --noEmit`) | 0 | вывод пустой, ошибок нет |
| 5 | `sed -n '5933,6066p' ... \| grep -nE "SessionExecutor\|fetch(\|https?://\|console\.\|TODO\|live"` | — (no-match) | совпадений нет: тесты только на `FakeExecutor`/`tempDir`, сети/live нет |

## Карта DoD (PLAN C6) ↔ evidence

### Тест 1 — «runs the full best-of-N fixture through plan_review with fake sessions» (5933–5975)
Требование карточки (PLAN:925-930): n=3, три заданных плана, заданные баллы
судьи, `plan_review: pass` → `implementing`; ровно 3 planner-вызова
(`agent=planner`, ids `plan-g1-node-0..2`, planner permissions), ровно 1 судья
(`agent=reviewer`, id `plan-g1-judge`); в `run.md` таблица B; `PLAN.md` = победитель.

- Фазы/баллов: `threePlans()` (Goal A/B/C), судья totals 8/20/12 → winner idx 1;
  assert `phase === "implementing"` (5946).
- Волна: `plannerCalls` deepEqual ids `[plan-g1-node-0,1,2]` (5948-5951);
  у каждого `agent === agents.planner` и `permissions` deepEqual
  `stackPermissions("planner")` (5952-5955).
- Судья: `judgeCalls.length === 1`, id `plan-g1-judge`, `agent === agents.reviewer`,
  permissions reviewer (5956-5960).
- Победитель: `lastPlanFanout.winner === 1` (5962); `PLAN.md`/`plan.json` = Goal B,
  Goal A/C отсутствуют в markdown, `planOf(state).hash === hash(markdown)` (5963-5968).
- `run.md`: блок `## Plan fan-out`, шапка таблицы
  `| idx | accent | valid | score | cost | model |`, строка idx 1 score 20,
  строка победителя (5970-5974; «candidate 2» — 1-based отображение idx 1).
- SPEC §8.2 (502-509): ровно 3 сессии/read-only permissions/пишет только
  выбранный план с совпадающим SHA-256 — покрыто.

### Тест 2 — «picks the same winner for three shuffled completion orders» (5977–6042)
Требование (PLAN:931-937): три Deferred-ответа, резолвы 0-1-2 / 2-0-1 / 1-2-0,
одинаковые баллы судьи → одинаковый `winner` и hash `PLAN.md`; чистая функция
C2 здесь не подменяет свойство волны.

- Реальная параллельность: executor возвращает неурезолвленный
  `new Promise` на кандидата, резолверы по idx (6003-6013); цикл ждёт
  `plannerInputs(executor).length === 3` до любого резолва (6017-6020) —
  все 3 сессии стартовали до завершения первой.
- Порядок задаётся резолвами в цикле по `order` с 10ms-гэпом на коммит (6022-6031);
  `completionOrder` сверяется с заданным `order`, а не выводится из баллов:
  `assert.deepEqual(completionOrder, [...order])` (6034). (Нюанс: маркер пишется
  в момент вызова резолвера; гэп 10ms даёт продакшну скоммитить кандидата до
  следующего резолва — порядок коммитов фактически задан тестом.)
- Одинаковые баллы во всех прогонах (5983-5987, totals 8/12/20), фаза
  `implementing` в каждом (6035).
- Итог: `winners` deepEqual `[2,2,2]`, `new Set(planHashes).size === 1` (6040-6041).
- SPEC §8.2 (510-512): детерминизм при разном порядке завершения — покрыто;
  равные баллы → меньший idx этим тестом не упражняется (баллы различны) — это
  зона C2, карточка C6 tie-break и не требует.

### Тест 3 — «fails before writing the plan when SPEC.md changes during the wave» (6044–6065)
Требование (PLAN:938-941): кандидат 0 перезаписывает `SPEC.md`; после волны —
`failed`, план не записан, exit 1, hash guard сработал до записи;
`executor.calls` без судейской сессии (reviewer → 0).

- Подмена: в обработчике `plan-g1-node-0` пишется `# SPEC tampered...` в
  `SPEC.md` (6050-6052), ответ кандидата при этом нормальный.
- Итог: `status === "failed"` (6057), `stackExitCode === 1` (6059),
  `PLAN.md` и `plan.json` отсутствуют (6060-6061), planner-вызовов 3 (6062),
  судейских инпутов 0 и инпутов с `agent === reviewer` — 0 (6063-6064).
- Сообщение: regex `/SPEC\.md changed (during plan fan-out|after approval)/` (6058).

#### Явное суждение по guard-тексту (ключевой вопрос задачи)
Фактически срабатывает общий guard: `readApprovedSpec` бросает
«SPEC.md changed after approval…» (`stack.ts:1102`); в fan-out этот бросок
ловится на входе к судье (`stack.ts:2726-2731`, `finish("failed", …generic…)`)
— до запуска судьи (`executor.run` судьи — `stack.ts:2902`, слот судьи —
2882+). Fan-out-специфичное сравнение с `manifest.hashBefore.spec`
(`stack.ts:2732-2736`, текст «during plan fan-out») в tamper-during-wave
сценарии недостижимо: `hashBefore.spec` равен утверждённому хэшу, поэтому
общий guard бросает первым. Та же картина в `writeWinnerPlan` (2406-2413).

Достаточно ли этого по карточке — да:
- Карточка C6 (PLAN:938-941) требует функционально: `failed`, плана нет,
  exit 1, guard до записи, судейских сессий нет. Конкретного текста ошибки
  карточка не требует.
- SPEC §8.5 (551-552): «изменение утверждённого SPEC.md во время волны
  обнаруживается до записи плана» — текст не нормируется. SPEC §8.2 guard-текст
  не нормирует вовсе.
- Инвариант PLAN #8 (строка 131): «SPEC SHA-256 guard до судьи и перед
  записью» — требование позиционное, а не текстовое. Позиция‑2731‑до‑судьи
  доказана независимо от лейбла: счётчик судейских инпутов = 0 в тесте, а
  отсутствие PLAN.md — до записи. Если бы guard убрали целиком, тест упал бы
  по judge=0/нет-плана, т.е. дизъюнкция в regex маскирует только выбор
  лейбла, не поведение.

Остаточный риск (не блокер C6, вне скоупа фикстуры): fan-out-специфичный
бранч 2732-2736 затенён общим guard'ом в этом пути — это мёртвый/дублирующий
код уровня C3; сужение regex до generic-текста или чистка бранча — отдельная
C3-правка, карточкой C6 (механическая, «тесты не меняют production-код»,
PLAN:944-945) не требуется.

## Регрессии / состояние / скоуп (проходы F/G/H, кратко)
- F: все 3 пункта «Что» карточки C6 и оба пункта «Как проверить» выполнены
  (см. таблицу: фильтр 3/3, файл 162/162, typecheck 0).
- G: дифф сегмента — только тесты (FakeExecutor/tempDir); продакшн-контракты
  не тронуты этой карточкой. Полный `stack.test.ts` зелён целиком — регрессий
  в файле нет. Деградация зависимостей/сеть: не применимо (fake only, п.5 таблицы).
- H: отладочного мусора в сегменте нет (grep п.5); non-goals SPEC соблюдены:
  live/paid не запускался и не заявляется evidence (SPEC §8.5, Q6);
  scope creep в сегменте не выявлено.

## Что не удалось проверить и почему
- Изолированный C6-only `git diff` против базы C5: рабочее дерево содержит
  незакоммиченные C1–C6 суммарно (`git diff HEAD` по файлу — 1408 строк),
  отдельной C5-базы в git нет. Сегмент 5933-6066 прочитан целиком и сверён с
  карточкой построчно; утверждение «только +3 теста» опирается на контекст
  задачи + этот построчный разбор.
- Полный `npm test` по всем suites: не запускался — карточка C6 в «Как
  проверить» требует только `stack.test.ts` и typecheck; другие suites вне
  скоупа этой верификации (C1–C5 не вердиктятся).
- Live-прогон: намеренно не запускался (не критерий приёмки, SPEC Q6).
