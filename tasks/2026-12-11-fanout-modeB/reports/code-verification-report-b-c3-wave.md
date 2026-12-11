# Code verification — C3 fan-out B, угол «волна кандидатов, судья и бюджет» (свежий прогон)

VERDICT: pass
Defect class: none

Объект: SPEC.md §4.4–4.6, Q1–Q5/Q7; PLAN.md карточка C3 (таблица судейского
коммита, бюджет п.4, гейты только `runnable>0`, reparse до гейтов,
sticky-снятие); дифф `src/v2/stack.ts` (`runPlanFanout`, строки 2145–2945 в
рабочем дереве) + `src/__tests__/v2/stack.test.ts` (suite «runStack plan
fanout mode B», строки 4665–5197). Resume/mixed-mode полнота (C4) и
A-регрессии в вердикт не входили по заданию.

## Таблица проверок (все прогнаны верификатором лично)

| Команда | Exit | Число | Хвост |
|---|---|---|---|
| `node --import tsx --test --test-name-pattern "runStack plan fanout mode B" src/__tests__/v2/stack.test.ts` | 0 | 17 pass / 0 fail | `ℹ tests 17, pass 17, fail 0` |
| `node --import tsx --test src/__tests__/v2/stack.test.ts` | 0 | 141 pass / 0 fail | `ℹ tests 141, suites 15, pass 141, fail 0` |
| `node --import tsx --test src/__tests__/v2/cli-stack.test.ts src/__tests__/v2/card-stack.test.ts` | 0 | 92 pass / 0 fail | `ℹ tests 92, pass 92, fail 0` |
| `node --import tsx --test src/__tests__/v2/plan-fanout.test.ts` | 0 | 4 pass / 0 fail | `ℹ tests 4, pass 4, fail 0` |
| `npm run typecheck` | 0 | 0 ошибок | `tsc --noEmit` без вывода |

Расхождение с evidence исполнителя: заявлен «фильтр plan fanout 18 pass»;
фактически suite режима B содержит 17 тестов (пересчитано по выводу и по
исходнику: в PLAN C3 перечислено ровно 17 имён). Монотонная ошибка evidence,
не дефект кода; вердикт опирается на собственные прогоны выше.

## Карта DoD/acceptance ↔ evidence (только угол волна/судья/бюджет)

| Пункт (SPEC/PLAN) | Evidence |
|---|---|
| Манифест+pending одним persist до первой сессии (SPEC §4.4.2, PLAN C3 п.1) | Код `stack.ts:2301-2307`: манифест, `planFanoutGeneration`, pending-слоты (`cost=0,costKnown=true`, `PLAN_FANOUT_PENDING_ERROR`) — один `persistRunState`. Тест «runs exactly n planner sessions…» — 3 слота в `run.json` |
| Preflight кандидатов и судьи по `plan-g<gen>-judge` до сессий (SPEC §4.4.1, PLAN п.3) | Код `stack.ts:2293-2299` — до persist манифеста и до сессий, модель судьи по `{id: judgeStepId, agent: options.agents.reviewer}`. Тесты «aborts before any session when the planner/judge price is unknown under --max-cost» (`executor.calls.length===0`; фейки ключуются по `plan-g*`-id, поэтому глобальный preflight `plan`/`plan-review` их не маскирует) |
| Параллельная волна, in-flight persist до `executor.run` каждого узла (PLAN п.2) | Код `stack.ts:2521-2636`: map ставит in-flight + persist синхронно до вызова executor, `Promise.all`. Тест «runs exactly n…»: ids `plan-g1-node-0..2`, агент planner, `stackPermissions("planner")`, одна модель, акценты 0/1/2 только в промпте |
| `parseStackPlan` сразу: невалид → `valid=false`+`invalidReason`, слот succeeded; сбой сессии → слот failed (PLAN п.2) | Код `stack.ts:2603-2617`. Тесты «excludes invalid candidates…» (проза + 9 карточек, причины записаны, `planLimitRework` не выставлен), «continues selection when one candidate session fails…» (failed-слот сохранён, судья получил 0 и 2) |
| Гейты волны только при `runnable.length > 0` (PLAN п.2) | Код `stack.ts:2483-2513`. Тест «rejects a wave when maxSteps leaves fewer sessions than runnable» (`invalid_input`, 0 сессий) |
| Судья reviewer, slot-first; гейты только при старте сессии; reparse до гейтов (PLAN п.4, P10/P14) | Код `stack.ts:2719-2798`: reparse-ветка и `scores`-ветка стоят до гейтов; гейты (maxSteps≥1, `agentBudgetError(reviewer)`, `!isRunCostKnown`/`priorCostKnown===false`, `totalCost >= maxCost`) — только перед сессией. Тесты «fails the phase on invalid judge scores» (failed, нет PLAN.md, нет scores) |
| Cost post-check судьи в памяти ДО persist; reparse-ревалидация stored-слота (`!isStepCostKnown` / `totalCost > maxCost`, строго `>`) — Minor S1 | Код: свежий путь `stack.ts:2878-2913` конверсия в памяти до единственного persist коммита сессии; reparse `stack.ts:2720-2739` — та же проверка на stored-слоте, равенство cap разрешено, при провале слот failed+`finish("failed")` без сессии. Тест «fails the phase when the judge session cost is unknown under --max-cost» (failed, scores нет, плана нет, слот failed) |
| Sticky `costKnown` снят в терминальных коммитах (кандидаты, судья-сессия, `selected`, reparse-ветки) | Код: `clearStickyIfKnown()` перед persist в `stack.ts:2619` (кандидат), `2702` (selected), `2736/2755` (reparse), `2904` (судья). Тест «sums candidate and judge cost…»: happy-path под `--max-cost` доходит до первого шага `plan_review`, `isRunCostKnown===true` |
| `recordAgentUsage` обеих сторон (PLAN п.2/п.4) | Код `stack.ts:2618` (кандидат), `2879` (судья). Тест «counts paid candidate sessions in agent usage»: `planner.sessions===3`, `reviewer.sessions===2` |
| SPEC-hash guards: вход, до судьи, перед записью (SPEC §4.4.6) | Код `stack.ts:2252` (вход), `2684` (перед судьёй, сверка с `hashBefore.spec`), `2366` (в `writeWinnerPlan`). Тестом в C3 не покрыто (C6) — проверено чтением кода |
| `assertMechanicalAgents` на победителе, ошибка → `failed` без перевыбора (SPEC §4.2) | Код `stack.ts:2386-2389`. Тестом в C3 не покрыто — проверено чтением кода |
| Пишется только winner; проигравшие не в workdir (SPEC §4.5/§6) | Код `stack.ts:2391` — единственный `writePlanFiles(winnerPlan)`. Тест «writes only the winner plan and its hash»: `plan.json.goal==="Goal C"`, hash `PLAN.md` === `state.plan.hash`, Goal A/B отсутствуют |
| `totalCost` = сумма кандидатов+судьи; unknown ≠ `$0` (SPEC §4.4.5) | Тест «sums candidate and judge cost and keeps unknown distinct from zero»: сумма по слотам сходится, unknown-кандидат → `isRunCostKnown===false`, артефакт `costKnown:false` |
| Артефакты `plan-candidate-<idx>` и `plan-fanout.json/.md` (SPEC §4.7) | Код `stack.ts:2174-2211`, `2433-2455`. Тест «writes candidate and phase artifacts…»: idx/accent/text/valid/sessionID/cost/costKnown/attempt/plan; судья/scores/winner/tieBreak/hashBefore |
| Все кандидаты невалидны → `failed`, PLAN.md не тронут, без судьи (SPEC §4.5) | Тест «fails the phase when every candidate is invalid without touching PLAN.md»: старый `PLAN.md` цел, `plan.json` нет, judge-сессий 0 |
| Невалидные баллы судьи → `failed` без записи плана (SPEC S5) | Тест «fails the phase on invalid judge scores» |
| Один писатель `run.json` (SPEC §6) | Все коммиты волны/судьи — синхронные блоки в `runPlanFanout` с `persistRunState` единственного писателя `runStack`; между присвоением слота и persist нет `await` |

## Что не удалось проверить тестом (проверено чтением кода; дыр в коде не нашлось)

- SPEC-hash подмена во время волны (C6-фикстура по плану) — гарды на местах (см. карту).
- `assertMechanicalAgents` отказ на победителе — код на месте, теста в C3 нет.
- Судья over-cap (`totalCost > maxCost`) на свежей сессии и равенство `== maxCost` — кода-чтение: post-check строгий `>` (`stack.ts:2891`, reparse `2722`), pre-gate `>=` (`2789`); прямого теста нет.
- Параллельность по времени и независимость от порядка завершения — структура `Promise.all` прочитана; детерминизм tie-break доказан unit-тестами C2 (4/4) и тестом артефактов (`tieBreak:"lowest-index"`, winner 0 при равных баллах).

## Итог

Дефектов в угле «волна кандидатов, судья и бюджет» свежего прогона не
выявлено: все 17 тестов C3, полный `stack.test.ts` (141/141), cli/card-stack
(92/92) и typecheck зелёны при личном перезапуске; критические места
(preflight до persist и до сессий, post-check до persist слота судьи,
reparse-ревалидация по S1, sticky в терминальных коммитах, `recordAgentUsage`
обеих сторон, гейты только при `runnable>0`/старте судьи, невалидные баллы →
`failed` без плана, запись только победителя) сверены с кодом построчно.
Pass ограничен заявленным углом: resume/mixed-mode полнота — карточка C4.
