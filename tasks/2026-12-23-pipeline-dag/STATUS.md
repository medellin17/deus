# STATUS: Pipeline DAG (кирпич 2) — read-only параллельный fan-out анализа с join

status: done (verified; base commit 9927baa — brick 2 + follow-up C6/C7; review fixes 2026-12-23 C8–C11 uncommitted — no owner commit command)
date: 2026-12-23

## Итог
- `--from-plan` принимает DAG `{goal, nodes}` (`PlanNode`: id, agent, mode, task, dependsOn, join); валидация fail-closed до первой сессии — `src/v2/pipeline-dag.ts`.
- `runPipeline` исполняет DAG волнами: analyze параллельно до cap (`--dag-parallel 1..5`, дефолт 3), join `concat` (код, 0 сессий) / `synthesize` (analyze-сессия с артефактами родителей в `{prev}`), change-узлы строго по одному с gate/mission-gate; fail-closed (`failed` → потомки `blocked`, независимые ветки доигрываются), resume по `id`, стоимость и артефакты `step-<id>.md` по узлу, `--max-cost` между волнами, `run.md` перечисляет узлы.
- Линейные `steps`-планы, статические пайплайны и stack fan-out A/B/C1 не менялись. Решения D1–D10 и non-goals — в `SPEC.md`; инвариант — `invariants/pipelines.md` C25; доки — `src/v2/docs/pipelines.md`.
- Follow-up C6 (после ревью 53591c7): null-safe `printHumanResult` на resumed DAG state (`cli.ts`), отклонение дублей `dependsOn` и `join` (оба вида) у `change`, preflight «ни `steps`, ни `nodes`» и `--dag-parallel` с линейным планом — до сервиса. C7 — синк инвариантов/сводных карт/STATUS.

## Evidence (A1–A10)
| ID | Проверка | Результат |
|---|---|---|
| A1 | `node --import tsx --test src/__tests__/v2/pipeline-dag.test.ts` | exit 0, 48 pass (валидация + негативные кейсы); C6: кейсы дубли `dependsOn` и `synthesize` у `change` — pass (verifier C6) |
| A2 | `pipeline-dag-run.test.ts` (3 ветки, max concurrent === 3, 4-я ждёт); unit-проверка `timeoutMs` | pass; каждый вход executor получает `timeoutMs` (unit-проверка); общего wave-таймаута нет |
| A3 | `pipeline-dag-run.test.ts` concat/synthesize | pass |
| A4 | `pipeline-dag-run.test.ts` change-соло, два change, gate-ретрай; mission-gate в DAG (C10) | pass |
| A5 | `pipeline-dag-run.test.ts` fail-closed blocked + независимая ветка | pass |
| A6 | `pipeline-dag-run.test.ts` resume по id, abort → interrupted | pass |
| A7 | `pipeline-dag-run.test.ts` cost/артефакты/`maxCost` между волнами/`run.md` | pass |
| A8 | `cli-pipeline-dag.test.ts` (8 spawn-тестов) + `pipeline-dag.test.ts` | exit 1 до сервиса, 0 сессий |
| A9 | `npm run typecheck` → 0; `npm test` → 0, 2038/2038 (после review C8–C10); `pipeline.test.ts` без изменений | pass |
| A10 | инвариант C25, `src/v2/docs/pipelines.md`, DESIGN-LONG-HORIZON §10.3, INDEX/BACKLOG, `knowledge/patterns.md`; синк сводных карт и инвариантов после C6 | сделано в C5, C7 |

## Gate и verifier
- `card-gate` C1..C4: PASS (`.context/card-gate-C1..C4.log`).
- `verifier` (свежая сессия): VERDICT pass, дефектов нет; отчёт `.context/pipeline-dag-2026-12-23/verification.md`.
- `card-gate` C6: PASS (`.context/card-gate-C6.log`).
- `verifier` C6: VERDICT pass; отчёт `vibecoding/.context/deus-review-53591c7/c6-verification.md`.
- `card-gate` C7: PASS (grep-проверка карточки C7 → exit 0).
- Review 2026-12-23, C8–C10: `card-gate` C8 PASS, C9 PASS, C10 PASS (red skipped — test-only).

## Что не проверено / риски
- Живой LLM-прогон DAG-узлов: модель на машине недоступна; логика волн/join/change/resume покрыта unit-тестами с FakeExecutor.
- `runDag` доверяет `state.nodeStatus`: повреждённый/отредактированный `run.json` с `succeeded` без исполнения в `state.steps` не перезапустит узел (легитимным путём не возникает).
- Валидация DAG-плана выполняется в CLI (`--from-plan`), не внутри `runPipeline`; программный вызов `runPipeline({dag})` её минует.
- `run.md` показывает имя артефакта и для blocked-узлов (косметика).
- Per-node commit §8.3 #4 и поля `acceptance/workspace/budget/timeoutSeconds` — осознанно вне кирпича 2 (SPEC non-goals, D6–D7).

## Follow-up после ревью 2026-12-23 (C8–C11)
- C8: abort в DAG-ветке приоритетнее `--max-cost` (→ `interrupted`); равенство `--max-cost` валит только при оставшихся узлах, завершённый прогон с равенством успешен; +3 unit-теста.
- C9: лимит `task ≤ 4000` применяется и к `join:"concat"`; +1 unit-тест.
- C10: unit-тест mission-gate в DAG (`recon` → `fix` change ждёт `waiting`).
- C11: синхронизированы SPEC D5, STATUS, BACKLOG, PLAN.
- Проверка: `npm run typecheck` exit 0; `npm test` exit 0, 2038/2038. Первый полный прогон дал несвязанный флейк `team.test.ts` «does not merge when aborted during the task gate» — отдельно и в повторном полном прогоне pass.

## Артефакты
- SPEC/PLAN: рядом (эта папка).
- Verification: `.context/pipeline-dag-2026-12-23/verification.md`.
- Коммиты 53591c7 (brick 2) и 9927baa (follow-up C6/C7); правки по ревью 2026-12-23 (C8–C11) не закоммичены (нет команды владельца).
- Отчёты ревью: `vibecoding/.context/deus-review-53591c7/` (final-review.md, c6-verification.md).
