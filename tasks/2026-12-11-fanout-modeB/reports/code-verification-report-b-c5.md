# Code Verification — C5 fan-out B (observability)

VERDICT: pass
Defect class: none

Scope: только карточка C5 (progress-формат + рендер run.md) против PLAN C5
(строки 836–900, таблица payload C3 строки 581–592) и SPEC §4.7/§8.2
(наблюдаемость, unknown ≠ $0). Генерация событий C3 и C6/C7 не вердиктились;
payload C3 проверялся только как вход потребления.

## Таблица проверок

| Команда | Exit | Ключевое число | Хвост |
|---|---|---|---|
| `node --import tsx --test src/__tests__/v2/plan-fanout.test.ts` | 0 | tests 7, pass 7, fail 0 | duration_ms 134; включает «prints the exact plan fan-out progress lines», «renders the plan fan-out table from the active manifest and the stored summary», «renders unknown cost as unknown» |
| `node --import tsx --test src/__tests__/v2/cli-stack.test.ts` | 0 | tests 11, pass 11, fail 0 | duration_ms 2838; включает «prints plan fan-out progress through printStackProgress» (mock.method console.error) |
| `node --import tsx --test src/__tests__/v2/pipeline.test.ts` | 0 | tests 37, pass 37, fail 0 | duration_ms 749; включает «renders the plan fan-out block in run.md without breaking Steps» |
| `npm run typecheck` | 0 | tsc --noEmit, 0 ошибок | `> tsc --noEmit` (пустой вывод) |
| Ручной пробник (node --import tsx --input-type=module -e, formatPlanFanoutProgress/renderPlanFanoutRunSummary) | 0 | 5 проб | `[stack] plan selected — candidate 1 (score 20/20, tie-break lowest-index)`; `[stack] plan judge — failed: bad (1m 1s, unknown)`; `[stack] plan candidate 5/5 — invalid: r (1s, unknown)`; `render(undefined,undefined) === []`; манифест running без winner → все отсутствующие поля `—`, `- Winner: —` |

Evidence исполнителя (7/7, 11/11, 37/37, typecheck 0) воспроизведено 1-в-1
независимым прогоном.

## Карта DoD C5 ↔ evidence

| Пункт PLAN C5 | Результат | Evidence |
|---|---|---|
| Типы событий строго по таблице payload C3 (`index,n,accent,valid/invalidReason,result`; judge `result`; selected `winner,n,score,maxScore:20,tieBreak`), без импорта `stack.ts` | pass | `plan-fanout.ts:667-696` (`PlanFanoutProgressResult`, union); импорты `plan-fanout.ts:1-5` — crypto/fanout/stack-plan/verdict, `stack.ts` не импортируется; эмиссия в `stack.ts:262-265,2607,2673,2754,2962` совпадает с таблицей (потребление сверено, генерация не вердиктилась) |
| Start: `[stack] plan candidate 1/3 — accent: <текст или "none">` (пустой акцент → `none`) | pass | `plan-fanout.ts:712`; тест plan-fanout байт-в-байт (idx0 `none`, idx1 — `PLAN_FANOUT_ACCENTS[1]`) |
| End valid: `[stack] plan candidate 1/3 — ok (12s, ~$0.0042)` | pass | `plan-fanout.ts:731` + `progressCost:704-707`; тесты byte-exact |
| End invalid: `— invalid: <причина> (12s, ~$0.0042)` | pass | `plan-fanout.ts:728-730`; тест byte-exact |
| End failed: `— failed: <error> (12s, unknown)` | pass | `plan-fanout.ts:725-727`; тест byte-exact (costKnown=false → `unknown`) |
| Judge: `[stack] plan judge — ok\|failed: <error> (12s, ~$0.0042)` | pass | `plan-fanout.ts:719-723`; тесты ok и failed byte-exact; пробник failed |
| Selected: `[stack] plan selected — candidate 2 (score 17/20, tie-break unique)` (`winner+1`, `score/maxScore`) | pass | `plan-fanout.ts:714-716`; тесты byte-exact; пробник `candidate 1 (score 20/20, tie-break lowest-index)` |
| `renderPlanFanoutRunSummary(manifest, summary)` → `## Plan fan-out`, таблица `idx \| accent \| valid \| score \| cost \| model`, строка победителя | pass | `plan-fanout.ts:753-800`; тесты manifest/summary/pipeline |
| Акцент из манифеста, после очистки — из `lastPlanFanout.nodes[].accent`; idx0 пустой → `—` | pass | `plan-fanout.ts:778,787`; тесты `\| 0 \| — \| ...` в обоих режимах |
| Активный манифест приоритетнее сводки | pass | ветка `if (manifest !== undefined)` (`:773`) раньше summary; тест `both` — строка манифеста, `planner/model` из сводки отсутствует |
| Отсутствующие поля → `—` (blocked/failed показывает то, что есть) | pass | `plan-fanout.ts:778` (valid undefined/score/cost/model), `:795-797` (`- Winner: —`); пробник running-манифеста |
| Unknown cost → `unknown`, не `$0` (SPEC §8.2) | pass | `progressCost:705`, `summaryCellCost:738-740`; тест «renders unknown cost as unknown» + assert отсутствия `$0.0000`; pipeline costKnown=false → `unknown` |
| `pipeline.ts`: B-блок после A перед Steps, A/Steps не изменены | pass | diff: `pipeline.ts:448-452` — только импорт + 3 строки после A-вызова (`:448-449` неизменен), перед `## Steps` (`:454`); pipeline-тест 37/37, assert порядка Plan fan-out < Steps и заголовка Steps |
| `cli.ts`: `printStackProgress` экспортирован, 4 события маршрутизируются в `formatPlanFanoutProgress` | pass | diff cli.ts: импорт, `export function printStackProgress` (`cli.ts:894`), cases `plan-fanout-*` (`:965-970`); wiring-тест cli-stack с mock console.error реально идёт через `printStackProgress` для всех 4 событий (6 строк), забытый case уронил бы тест |
| Существующие поля run.md не ломаются (SPEC §4.7) | pass | pipeline 37/37 включая legacy summary тесты |
| Scope: только формат/рендер, логика C3 не тронута | pass | diff C5-файлов: plan-fanout.ts:666-800 (progress+render), cli.ts +9/−1, pipeline.ts +4; отладочного мусора в новом коде нет |

## Проходы F/G/H (code-verifier)

- F (соответствие плану): все пункты «Что» C5 реализованы дословно; расхождений не выявлено.
- G (регрессии): потребители — `cli.ts printStackProgress` (switch без default, но все 4 новых case добавлены и покрыты wiring-тестом) и `pipeline.ts writeRunSummary` (read-only рендер уже валидированного состояния C4, пустой результат при отсутствии обоих источников → блок не выводится). Контракты A-рендера и Steps не изменены (diff + 37/37). Скрытого состояния нет: форматтер и рендер — чистые функции. Деградация: отсутствующие поля → `—`, unknown cost → `unknown`.
- H (качество): проглоченных исключений нет; секретов в рендере нет (sessionID/cost-сырьё в таблицу не попадают — только model/accent/valid/score/cost); escape `|`/переносов акцента и модели в markdownCell (`plan-fanout.ts:742-744`) — согласован с табличным форматом. Категории security/performance: не выявлено.

## Что не удалось проверить

- Генерация событий и payload в `stack.ts` (C3) — вне scope по заданию, проверялось только совпадение типов-потребителей с таблицей C3.
- C6 (DoD-фикстура) и C7 (docs delta) — вне scope.
- Live/paid прогон не запускался — по SPEC Q6 не является критерием приёмки.

VERDICT: pass
Defect class: none
