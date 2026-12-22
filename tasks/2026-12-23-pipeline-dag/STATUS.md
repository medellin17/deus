# STATUS: Pipeline DAG (кирпич 2) — read-only параллельный fan-out анализа с join

status: done (verified; коммит не делался — не было команды владельца)
date: 2026-12-23

## Итог
- `--from-plan` принимает DAG `{goal, nodes}` (`PlanNode`: id, agent, mode, task, dependsOn, join); валидация fail-closed до первой сессии — `src/v2/pipeline-dag.ts`.
- `runPipeline` исполняет DAG волнами: analyze параллельно до cap (`--dag-parallel 1..5`, дефолт 3), join `concat` (код, 0 сессий) / `synthesize` (analyze-сессия с артефактами родителей в `{prev}`), change-узлы строго по одному с gate/mission-gate; fail-closed (`failed` → потомки `blocked`, независимые ветки доигрываются), resume по `id`, стоимость и артефакты `step-<id>.md` по узлу, `--max-cost` между волнами, `run.md` перечисляет узлы.
- Линейные `steps`-планы, статические пайплайны и stack fan-out A/B/C1 не менялись. Решения D1–D10 и non-goals — в `SPEC.md`; инвариант — `invariants/pipelines.md` C25; доки — `src/v2/docs/pipelines.md`.

## Evidence (A1–A10)
| ID | Проверка | Результат |
|---|---|---|
| A1 | `node --import tsx --test src/__tests__/v2/pipeline-dag.test.ts` | exit 0, 48 pass (валидация + негативные кейсы) |
| A2 | `pipeline-dag-run.test.ts` (3 ветки, max concurrent === 3, 4-я ждёт); verifier /tmp-скрипт по `timeoutMs` | pass; свой `timeoutMs` на узел, общего wave-таймаута нет |
| A3 | `pipeline-dag-run.test.ts` concat/synthesize | pass |
| A4 | `pipeline-dag-run.test.ts` change-соло, два change, gate-ретрай | pass |
| A5 | `pipeline-dag-run.test.ts` fail-closed blocked + независимая ветка | pass |
| A6 | `pipeline-dag-run.test.ts` resume по id, abort → interrupted | pass |
| A7 | `pipeline-dag-run.test.ts` cost/артефакты/`maxCost` между волнами/`run.md` | pass |
| A8 | `cli-pipeline-dag.test.ts` (8 spawn-тестов) + `pipeline-dag.test.ts` | exit 1 до сервиса, 0 сессий |
| A9 | `npm run typecheck` → 0; `npm test` → 0, 2030/2030; `pipeline.test.ts` без изменений | pass |
| A10 | инвариант C25, `src/v2/docs/pipelines.md`, DESIGN-LONG-HORIZON §10.3, INDEX/BACKLOG, `knowledge/patterns.md` | сделано в C5 |

## Gate и verifier
- `card-gate` C1..C4: PASS (`.context/card-gate-C1..C4.log`).
- `verifier` (свежая сессия): VERDICT pass, дефектов нет; отчёт `.context/pipeline-dag-2026-12-23/verification.md`.

## Что не проверено / риски
- Живой LLM-прогон DAG-узлов: модель на машине недоступна; логика волн/join/change/resume покрыта unit-тестами с FakeExecutor.
- Mission-gate в DAG-ветке не покрыт отдельным unit-тестом (manual review кода: тот же `findLoadBearingBlockers`).
- `run.md` показывает имя артефакта и для blocked-узлов (косметика).
- Per-node commit §8.3 #4 и поля `acceptance/workspace/budget/timeoutSeconds` — осознанно вне кирпича 2 (SPEC non-goals, D6–D7).

## Артефакты
- SPEC/PLAN: рядом (эта папка).
- Verification: `.context/pipeline-dag-2026-12-23/verification.md`.
- Коммит не делался (не было команды владельца).
