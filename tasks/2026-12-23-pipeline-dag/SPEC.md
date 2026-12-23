# SPEC: Pipeline DAG — параллельный read-only fan-out анализа с join

> Task: 2026-12-23-pipeline-dag
> Status: closed (verified 2026-12-23)
> Project: existing
> Architecture: ARCH-2
> Опора: `DESIGN-LONG-HORIZON.md` §8, §10.3; `DESIGN-BOARD-IDEAS.md` §4; `DESIGN-FANOUT.md` (не дублировать stack fan-out A/B/C1).

## 1. Проблема

Pipeline-слой deus исполняет шаги строго последовательно: `plan.json` — плоский
`{goal, steps: PlanStep[]}` без зависимостей (`src/v2/types.ts:118-124`),
`runPipeline` идёт `for (index…)` (`src/v2/pipeline.ts:879`), `{prev}` — только
текст последнего успешного шага (`pipeline.ts:746-749`), resume и артефакты
привязаны к индексу (`validateResume` `pipeline.ts:492-501`,
`step-NN-<id>.md` `pipeline.ts:236-238`). Независимые recon/options/audit/review
ветки нельзя запустить параллельно, а join-узла нет. Stack fan-out A/B/C1
работает только в stack-фазах и план→доску (`DESIGN-FANOUT.md:3`, L32-35).

## 2. Цель

Кирпич 2 roadmap: `plan.json` умеет DAG read-only анализа с волновым
параллельным исполнением до cap, join-узлом (`concat`/`synthesize`), одним
worktree, без расширения прав; change-узлы в DAG исполняются строго по одному
с gate; состояние/resume/стоимость/артефакты — по узлу; невалидный граф
падает до первой сессии.

## 3. Решения по развилкам (приняты оркестратором на реконе)

- **D1. Формат плана.** DAG-план — `{goal, nodes: PlanNode[]}`; линейный —
  `{goal, steps: PlanStep[]}` как сегодня. В одном файле ровно одно из двух.
  DAG принимается только через `--from-plan <file>` (или `--resume` уже
  начатого DAG-прогона из `run.json`). `generatePlan`/`--plan-only` DAG не
  генерируют.
- **D2. `join: "concat"`** — детерминированный код-узел: ждёт всех родителей,
  артефакт = конкатенация артефактов родителей в порядке `dependsOn` с
  заголовками `## <parent-id>`, агентская сессия не запускается, cost=0.
  `agent`/`task` у такого узла не требуются.
- **D3. `join: "synthesize"`** — обычный `analyze`-узел с агентом, который
  запускается после всех родителей; в его промпт (в `{prev}`) подаётся та же
  конкатенация артефактов родителей. Это отдельный валидируемый шаг, а не
  LLM-fan-in вердикта: агрегация вердиктов остаётся кодом (согласует
  `DESIGN-FANOUT.md:108-110` и §8.2-8.3 LONG-HORIZON). `join` любого вида
  допустим только у `mode:"analyze"`; change-узел с `join` отклоняется
  валидацией (у него может быть не больше одного родителя).
- **D4. `join` обязателен** ровно для узлов с `dependsOn.length >= 2`; у
  узлов с 0–1 родителем `join` запрещён. Обычный узел с одним родителем
  получает артефакт родителя в `{prev}` (для корня `{prev}` = текст планировщика
  или пусто, как сегодня).
- **D5. Cap параллелизма** — CLI-флаг `--dag-parallel <N>`, `N` 1..5, дефолт 3
  (тот же предел, что `MAX_FANOUT_N = 5`). Флаг допустим только для `--from-plan`
  с DAG-планом (`nodes`) и запрещён с `--resume` (возобновлённый DAG держит cap из
  `state.dag.parallel`), иначе ошибка до сессий. Новых секций в `deus.json` не заводим.
- **D6. Change-узлы.** В DAG запускаются строго по одному: если в ready-set
  есть change — волна = только он (никакой другой узел не идёт параллельно).
  Gate/`requireChanges`/mission-gate — как у линейного change (`planToSteps`,
  `pipeline.ts:904-921`). Изменения остаются в worktree, применяются один раз
  в конце существующим `applyRun` (как сегодня); per-node commit из §8.3 #4 —
  вне кирпича 2 (несовместим с текущей моделью apply).
- **D7. Поля узла.** Поддержаны: `id`, `agent`, `mode`, `task`, `dependsOn`,
  `join`. Неизвестные ключи (`acceptance`, `workspace`, `budget`,
  `timeoutSeconds`, `permissions` и любые другие) — ошибка валидации
  (fail-closed); никаких новых агентов/прав из плана. Пределы: ≤16 узлов
  (`MAX_DAG_NODES = 16`), `id` по `ID_PATTERN` (`planner.ts:11`, kebab ≤40),
  `task` ≤4000 символов (`MAX_TASK_CHARS`).
- **D8. Статусы и состояние.** Линейные шаги (`StepExecution.status`) не
  меняем. Для DAG в `run.json` — состояние узлов по `id`
  (`pending|succeeded|failed|blocked|interrupted`); исполнения/стоимость узла —
  в `state.steps` с `stepId = id` (поиск по id, не по индексу). `interrupted`
  ставится узлам, бывшим в полёте при abort; `blocked` — потомки `failed`.
- **D9. Артефакты.** Для DAG: `step-<id>.md`, `step-<id>-attempt-N.md` (без
  индекса). Для линейных планов/статических пайплайнов — прежние
  `step-NN-<id>.md` (обратная совместимость). `run.md` перечисляет все узлы
  DAG: id, статус, стоимость, артефакт.
- **D10. Стоимость.** По узлу (включая concat=0); лимит `--max-cost`
  проверяется между волнами (итог по завершённой волне), а не внутри узла;
  при неизвестной цене и заданном `--max-cost` отказ до первой сессии
  (`preflightCostCap`). Итог печатает `cost=$X` или `cost=unknown`.

## 4. Scope

- Новый модуль `src/v2/pipeline-dag.ts`: типы/валидация DAG и чистые функции
  планировщика (ready-set, blocked-пропагация, выбор волны, контекст родителей).
- `src/v2/pipeline.ts`: ветка DAG в `runPipeline` (переиспользует `runStep`,
  gate, baseline, mission-gate, preflight, `finish`, `run.md`), параллельные
  волны analyze через `Promise.all`, change-соло, concat/synthesize,
  resume по id, артефакты по id.
- `src/v2/cli.ts`: `--from-plan` понимает `nodes`, `--dag-parallel`, resume
  DAG-прогона, запись DAG-плана в `.deus/runs/<runId>/plan.json`.
- `src/v2/types.ts`: `PlanNode`, `DagPlan`, `DagNodeStatus`, поля `RunState`.
- Тесты `src/__tests__/v2/pipeline-dag*.test.ts` (+ cli), инвариант в
  `invariants/pipelines.md`, `src/v2/docs/pipelines.md`.

## 5. Non-goals

- Не менять stack fan-out A/B/C1 (`fanout.ts`, `plan-fanout.ts`, `stack.ts`,
  `team.ts`, `conductor.ts`, board/swarm/V1).
- Планировщик не генерирует DAG; `--plan-only` без изменений.
- Нет Steward/D1–D4, нет per-node workspace/budget/acceptance/timeout,
  нет per-node commit, нет `--resume --from-plan` (смена плана = новый прогон
  через `--from-plan`), нет новых конфиг-секций `deus.json`.
- Не менять формат/поведение линейных `steps`-планов и статических пайплайнов
  `build`/`fix`/`audit`.

## 6. Критерии приёмки

| ID | Критерий | Evidence |
|---|---|---|
| A1 | `--from-plan` принимает `{goal, nodes}`; валидация fail-closed: дубли/не-kebab/`id`>40, дубли `dependsOn`, неизвестный `dependsOn`, самозависимость, цикл, неизвестный агент (по live-списку), неизвестный ключ узла, `join` без ≥2 родителей, мульти-родитель без `join`, `join` у `change`, >16 узлов, пустой/длинный task, `change` без analyze-потомка, оба `steps`+`nodes`/ни одного | unit `pipeline-dag.test.ts` + cli-тест: exit≠0, 0 вызовов executor; neither steps/nodes и `--dag-parallel` с linear steps — до сервиса |
| A2 | Analyze-узлы исполняются волнами параллельно до cap (`--dag-parallel`, дефолт 3, 1..5); лишние ready ждут; каждый вызов executor получает `timeoutMs` (per-node поле запрещено D7; общего wave-таймаута нет) | unit-тест: 3 ветки реально идут одновременно (max concurrent = 3), 4-я ждёт; каждый вход executor содержит `timeoutMs` |
| A3 | `join: "concat"` — детерминированный артефакт-конкатенация (порядок `dependsOn`, заголовки `## <id>`), 0 сессий, cost=0; `join: "synthesize"` — одна analyze-сессия после всех родителей, в промпте `{prev}` = конкатенация артефактов родителей | unit-тесты: число вызовов executor, содержимое промпта, содержимое `step-<id>.md` |
| A4 | Change-узлы в DAG не параллельны: при готовом change волна = только он (max concurrent = 1, analyze не идёт рядом); gate/`requireChanges`/mission-gate как сегодня; apply один раз в конце | unit-тест: два change-узла идут строго последовательно и без одновременных analyze; gate-ретрай change |
| A5 | Fail-closed: `failed` узел → все транзитивные потомки `blocked` (0 сессий), независимые ветки доигрываются до терминала, прогон `failed` (exit≠0), в отчёте failed/blocked перечислены | unit-тест: ветка A падает, ветка B успешна, дети A blocked; статус и отчёт |
| A6 | Resume по `id`: `succeeded` пропускается без сессии; `failed` и `interrupted` повторяются; `blocked` пересчитывается от родителей; состояние узлов в `run.json` по `id` | unit-тест: первый прогон с abort/провалом, второй resume — счётчики вызовов и итог |
| A7 | Стоимость и артефакты по узлу: `step-<id>.md`/`step-<id>-attempt-N.md`, cost узла в `run.json`, лимит `--max-cost` проверяется между волнами, `cost=$X`/`cost=unknown`, `run.md` перечисляет узлы | unit-тесты артефактов/стоимости/лимита/`run.md` |
| A8 | Невалидный граф падает до первой сессии (0 вызовов executor, CLI exit≠0, план не пишется в state как running) | unit + cli-тест |
| A9 | Обратная совместимость: статические пайплайны, planner-план (`steps`), линейный `--from-plan`/`--resume`, прежние имена артефактов; `npm run typecheck` exit 0 и полный `npm test` exit 0 | вывод команд в evidence + вердикт `verifier` |
| A10 | Docs/invariants/memory: новый инвариант в `invariants/pipelines.md` (с тестовой проверкой), раздел в `src/v2/docs/pipelines.md`, отметка кирпича 2 в `DESIGN-LONG-HORIZON.md`, `INDEX.md`/`BACKLOG.md`/`STATUS.md`, запись урока в `knowledge/` | diff + отчёт docs/memory delta |

## 7. Инварианты и границы

- Один worktree на прогон; analyze-узлы всегда с `READ_ONLY_RULES`
  (edit/shell/subagent deny) — права назначает код, не план.
- `PlanNode` не может добавить агента/право/permission-правило.
- Прогон без DAG-плана ведёт себя как до изменений.
- Живой прогон не заменяет unit-тесты; `verifier` — свежая сессия.
