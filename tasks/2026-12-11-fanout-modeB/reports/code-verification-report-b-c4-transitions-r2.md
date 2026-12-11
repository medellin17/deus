# Code verification (r2) — C4, угол «переходы/resume», повтор после фикса F1

VERDICT: pass
Defect class: none

Scope: только инвариант F1 и переходы resume (`judging|selected`, легитимные judging-сценарии).
Asserts/scoping сверх F1 — соседний угол, здесь не вердиктится (по заданию).
Предыдущий вердикт: `.context/code-verification-report-b-c4-transitions.md` (fail/code, F1 Major).

## Проверки (команда → exit → число)

| Команда | Exit | Результат |
|---|---|---|
| `node --import tsx --test --test-name-pattern="rejects a judging manifest" src/__tests__/v2/stack.test.ts` | 0 | tests 2, pass 2, fail 0 |
| `node --import tsx --test --test-name-pattern="<16 имён C4 из PLAN>" src/__tests__/v2/stack.test.ts` | 0 | tests 16, pass 16, fail 0 |
| `node --import tsx /tmp/opencode/c4-r2-probe.mts` (собственный стенд верификатора вне репозитория, свежий сценарий, не прошлый probe) | 0 | A: calls `[]`, `invalid_checkpoint: … in judging must have all nodes done…`. A2: calls `[]`, тот же отказ. A3 (bonus): calls `[]`, `… in selected must have all nodes done…`. L1: `plan-g1-judge` только среди `plan-g*`, judgeAttempt 2, winner 0. L2: plan-g* вызовов 0, winner 1 (из сохранённого текста). L3: plan-g* вызовов 0, winner 0. (`status:"failed"` в L1–L3 — остановленный implementer стенда после принятого плана; winner выставлен = фаза planning завершена.) |
| `node --import tsx --test src/__tests__/v2/stack.test.ts` | 0 | tests 159, pass 159, fail 0 (suites 15) |
| `npm run typecheck` | 0 | 0 ошибок |

## Карта DoD/acceptance ↔ evidence

| Пункт | Evidence | Итог |
|---|---|---|
| F1: `judging` + pending-кандидат → `invalid_checkpoint` до сессии, 0 вызовов executor (probe A) | Новый тест «rejects a judging manifest with a pending candidate…» (фильтр 2/2); независимый probe A (свой стенд): calls `[]`, код `invalid_checkpoint` | OK |
| F1-вариант: `judging` + 0 валидных + failed-done → `invalid_checkpoint`, 0 вызовов | Новый тест «rejects a judging manifest with no valid candidate…»; независимый probe A2: calls `[]`, тот же отказ | OK |
| Тот же инвариант для `selected` (фикс заявлен для `judging\|selected`) | Probe A3 (bonus): `selected` + pending node → calls `[]`, `invalid_checkpoint … in selected …` | OK |
| Assert enforced: `judging\|selected` ⇒ все узлы `done` ∧ валидных ≥1 | `plan-fanout.ts:457-461`; вызов на resume до сессий: `stack.ts:3220` (`assertStackState`) → `473` (`assertPlanFanoutManifest`), до `runPlanFanout` | OK |
| Защита при обойдённом assert: волна недостижима из `judging` | Чтение `stack.ts:2519` — волновой блок только при `planned\|running` (комментарий 2515-2518). В `runPlanFanout` ровно два `executor.run`: волна (`2619`, внутри этого гарда) и судья (`2902`). При обойдённом assert из `judging`: волна пропущена; при 0 валидных — `failed` до судьи (`2713-2724`); при ≥1 валидном — только reparse/судья, планер не оплачивается | OK |
| Легитимный `judging`: reparse `slot.text` до гейтов, 0 сессий судьи/планеров | Тест «reparses stored judge text…» в фильтре 16 (включая исчерпанные ровно `maxSteps`/`maxCost`); probe L2: plan-g* вызовов 0, winner 1 именно из сохранённого текста (resume-executor дал бы 0) | OK |
| Легитимный `judging`: failed-судья → только судья `attempt=2` | Тест «retries a failed judge session and only the judge» в фильтре 16; probe L1: среди `plan-g*` ровно `plan-g1-judge`, attempt 2, winner 0 | OK |
| Легитимный `selected`: 0 сессий plan-g*/судьи, тот же winner | Тест «resumes selected scores without a new judge session» в фильтре 16; probe L3: plan-g* вызовов 0, winner 0 | OK |
| Остальные переходы C4 не сломаны фиксом (planned/running reparse, mixed-mode, Q7, B+A) | Фильтр 16/16; полный `stack.test.ts` 159/159; typecheck 0 | OK |

## Что не удалось проверить

- Поведение новых тестов на старом (до фикса) коде — код по заданию не правился/не откатывался; что на старом коде падали (заявление исполнителя) не воспроизводилось. Достигнутый инвариант доказан на текущем коде тестами + независимым probe.
- Asserts/scoping детали сверх инварианта F1 — вне угла по заданию.
- Live-выполнение — non-goal (Q6, только fake executor).
