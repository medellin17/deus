# PLAN: Pipeline DAG — параллельный read-only fan-out анализа с join

> Task: 2026-12-23-pipeline-dag
> Status: closed
> SPEC: [SPEC.md](SPEC.md) (ARCH-2, active — confirmed by the owner 2026-12-23)
> Исполнители — локальная модель (`strata/qwen4-...`): карточки мелкие, брифы жёсткие, `Type: mechanical` → `implementer-local`, `exploratory` → `implementer`.

## Architecture (ARCH-2)

### Границы и seam

```
cli.ts ──> pipeline.ts (runPipeline)
              │  linear: for (index…) → runStep (как сегодня, не трогаем)
              └─ DAG:    волны → Promise.all(runStep по узлам) → run.md/run.json
                          │
                          ├─ pipeline-dag.ts (новый, чистый, без I/O):
                          │    validateDagPlan, parsePlanDocument,
                          │    dagReadySet, dagPropagateBlocked, dagSelectWave,
                          │    dagIsTerminal, dagParentsContext, planNodeToStep
                          ├─ types.ts: PlanNode, DagPlan, DagNodeStatus, RunState.dag/nodeStatus
                          └─ fanout.ts/plan-fanout.ts/stack.ts — НЕ трогаем (A/B/C1 отдельно)
```

- **Новый модуль `src/v2/pipeline-dag.ts`** (чистые функции, без fs/executor) — вся
  валидация графа и выбор волны; тестируется без executor и без git.
- **`src/v2/pipeline.ts`** — ветка DAG в `runPipeline`; переиспользует существующие
  `runStep` (attempt/gate/requireChanges/cost), `effectiveBaseline`, mission-gate,
  `preflightCostCap`, `finish`, `writeRunSummary`. Линейный цикл остаётся как есть.
- **`src/v2/cli.ts`** — только разбор `--from-plan` (steps|nodes), `--dag-parallel`,
  resume DAG-прогона и preflight-ошибки до сервиса.
- **Состояние и инварианты:** `RunState.dag = {goal, nodes, parallel}`,
  `RunState.nodeStatus` по `id`; `state.steps` — исполнения по `stepId = id`
  (поиск по id, не по индексу). Статус не выводится из индекса.
- **Развитие / Revisit when:** per-node workspace/budget/acceptance/timeout или
  per-node commit — отдельный SPEC (кирпич 2.5 / board DAG кирпич 3); DAG от
  планировщика (`--plan-only`) — отдельный SPEC. Проверки — unit-тесты с
  FakeExecutor + CLI spawn-тесты; живой прогон не заменяет unit.

### Подтверждённые факты рекона (2026-12-23)

- `Plan {goal, steps}` и `validatePlan` — `src/v2/planner.ts:20-23,159-228`;
  `MAX_STEPS=8`, `MAX_TASK_CHARS=4000`, `ID_PATTERN=/^[a-z0-9][a-z0-9-]{0,39}$/`
  — `planner.ts:9-11`; неизвестные ключи шага молча теряются — `planner.ts:220`.
- `PlanStep {id, agent, mode, task}` — `src/v2/types.ts:118-124`;
  `planToSteps` даёт analyze `READ_ONLY_RULES`, change — `gate/requireChanges`
  — `planner.ts:230-239`; `READ_ONLY_RULES` (edit/shell/subagent deny) —
  `src/v2/pipelines.ts:3-7`.
- `RunPipelineOptions` — `pipeline.ts:31-66`; `runPipeline` — `pipeline.ts:509`;
  линейный цикл — `pipeline.ts:879-975`; `runStep` замыкание (attempt-цикл, gate,
  requireChanges, cost, retry-артефакт) — `pipeline.ts:753-877`; `{prev}` только
  последний успешный — `pipeline.ts:746-749`; промпт `compileTemplate`
  `{task|prev|diff}` — `pipeline.ts:145-149,920-924`.
- `validateResume` по индексу — `pipeline.ts:492-501`; skip succeeded —
  `pipeline.ts:898-902`; `step-NN-<id>.md` — `pipeline.ts:236-238`;
  `writeStepArtifact` — `pipeline.ts:253-333`; `writeRunSummary` —
  `pipeline.ts:361-490`; plan.json пишется `pipeline.ts:514-524,679-683`;
  mission-gate перед change — `pipeline.ts:904-921`; `preflightCostCap` —
  `pipeline.ts:510`; `totalCost/isRunCostKnown` — `pipeline.ts:206-225`.
- `PipelineStepDef {id, agent, model?, task, permissions?, workspace?, timeoutMs?,
  gate?, requireChanges?}` — `types.ts:16-35`; `StepExecution` — `types.ts:82-115`;
  `RunState` — `types.ts:140-175`; `ExecutorInput/Executor` — `types.ts:177-189`.
- CLI: `--from-plan` — `cli.ts:266-267,3478-3488`; `readPlanFile` —
  `cli.ts:1435-1446`; `--team-parallel` — `cli.ts:585,913`; resume-ветка
  (`state?.plan`) — `cli.ts:3413-3421`; вызов `runPipeline` — `cli.ts:3663`.
- Тесты: FakeExecutor и `baseOptions` — `src/__tests__/v2/pipeline.test.ts:34-121`;
  CLI-тесты — spawn `src/v2/cli.ts` (`src/__tests__/v2/cli-pipeline.test.ts:1-30`);
  команды — `npm run typecheck`, `npm test`.

## C1. DAG-схема, валидация и разбор плана

- Type: mechanical
- Status: done
- Files: src/v2/types.ts, src/v2/pipeline-dag.ts, src/__tests__/v2/pipeline-dag.test.ts
- Read: src/v2/planner.ts:1-40,130-240; src/v2/types.ts:110-190; SPEC.md D1-D4, D7

### Зачем?
Fail-closed контракт DAG-плана до любых сессий (A1, A8).

### Что?
1. В `types.ts` добавь экспорты: `DagJoin = "concat" | "synthesize"`;
   `PlanNode { id: string; agent?: string; mode: "analyze" | "change"; task?: string;
   dependsOn: string[]; join?: DagJoin }`; `DagPlan { goal: string; nodes: PlanNode[] }`;
   `DagNodeStatus = "pending" | "succeeded" | "failed" | "blocked" | "interrupted"`.
2. В новом `src/v2/pipeline-dag.ts`: `export const MAX_DAG_NODES = 16` и
   `export function validateDagPlan(value: unknown, agents?: PlanAgent[]): DagPlan`
   (импорт `PlanAgent` из `./planner.ts`). Бросает `Error` с понятным текстом:
   - value — объект; `goal` — непустая строка; `nodes` — непустой массив ≤16;
     только допустимые ключи верхнего уровня (`goal`, `nodes`);
   - каждый узел — объект; разрешены только ключи `id, agent, mode, task, dependsOn, join`;
     любой другой ключ → `unsupported field "<ключ>"`;
   - `id` по `ID_PATTERN` (`/^[a-z0-9][a-z0-9-]{0,39}$/`), уникальный;
   - `mode` ∈ `analyze|change`;
   - `dependsOn` — обязательный массив строк; все id существуют; без self; граф без циклов
     (Kahn или DFS; ошибка называет узел);
   - `join`: если есть — только `concat|synthesize`; `dependsOn.length >= 2` без `join` →
     ошибка «multi-parent node needs join»; `join` при `dependsOn.length < 2` → ошибка;
     `join` (и `concat`, и `synthesize`) допускается только при `mode:"analyze"`;
   - `dependsOn` без повторяющихся id (дубль → ошибка валидации);
   - `agent`: для `join:"concat"` необязателен (если задан — строка); для остальных
     обязателен (непустая строка); если `agents` передан — имя ищется без учёта регистра
     (как в `validatePlan`) и нормализуется к каноническому, иначе ошибка со списком
     доступных; если `agents` не передан — проверка имени пропускается (структурная валидация);
   - `task`: для `join:"concat"` необязателен; для остальных — непустая строка ≤4000
     (константа `MAX_TASK_CHARS = 4000` локально в `pipeline-dag.ts`);
   - если есть `change`: для каждого change-узла существует достижимый от него потомок
     `mode:"analyze"` (обход по детям), иначе ошибка `change node <id> must be followed by an analyze node`;
   - вернуть нормализованный `{ goal: trim, nodes }` (dependsOn в исходном порядке;
     необязательные поля добавлять только если заданы; agent — канонический при переданном списке).
3. `export function parsePlanDocument(value: unknown, agents: PlanAgent[]): { kind: "steps"; plan: Plan } | { kind: "dag"; plan: DagPlan }`:
   объект с обоими `steps` и `nodes` → ошибка `plan must contain either steps or nodes, not both`;
   только `nodes` → `validateDagPlan(value, agents)` → `{kind:"dag"}`;
   только `steps` → `validatePlan(value, agents)` (из `planner.ts`) → `{kind:"steps"}`;
   ни одного → ошибка.
4. Тесты в новом `src/__tests__/v2/pipeline-dag.test.ts` (node:test + assert):
   валидный DAG (3 recon-ветки + synthesize + change + review) проходит;
   ≥12 негативных кейсов (дубль id, плохой id, неизвестный dependsOn, self, цикл, неизвестный
   агент, неизвестный ключ узла `acceptance`, join при 1 родителе, 2 родителя без join,
   17 узлов, пустой task, change без analyze-потомка, concat с mode change, оба steps+nodes,
   ни steps ни nodes); нормализация агента и trim; `agents` не передан — структурно валидно.

### Зависимости и деградация
Нет. Откат: удалить `pipeline-dag.ts` и тест, откатить `types.ts`.

### Как проверить?
`npm run typecheck && node --import tsx --test src/__tests__/v2/pipeline-dag.test.ts` → exit 0.

## C2. Чистые функции планировщика DAG и маппинг узла в шаг

- Type: mechanical
- Status: done
- Files: src/v2/pipeline-dag.ts, src/__tests__/v2/pipeline-dag.test.ts
- Read: SPEC.md D2-D4, D6; src/v2/pipelines.ts:1-10; src/v2/planner.ts:230-239

### Зачем?
Вся логика волн/блокировок/контекста — детерминированные функции без I/O (A2, A3, A5).

### Что?
Добавь в `src/v2/pipeline-dag.ts` экспорты (импорт `READ_ONLY_RULES` из `./pipelines.ts`):
- `export type DagStatuses = Record<string, DagNodeStatus>`;
- `export function dagReadySet(plan: DagPlan, statuses: DagStatuses): PlanNode[]` —
  узлы в порядке `plan.nodes`, у которых статус отсутствует/`pending` и все родители
  имеют статус `succeeded`;
- `export function dagPropagateBlocked(plan: DagPlan, statuses: DagStatuses): DagStatuses` —
  новая копия map: повторять до фикс-точки, пока узел в `pending`/отсутствует и имеет
  родителя `failed` или `blocked` → `blocked`; прочие статусы не трогает;
- `export function dagSelectWave(plan: DagPlan, statuses: DagStatuses, parallel: number): PlanNode[]` —
  ready = `dagReadySet`; если среди ready есть `mode:"change"` → вернуть ровно первый
  по порядку плана change-узел (один, analyze не добавлять); иначе — первые `parallel`
  ready-узлов в порядке плана (cap `Math.max(1, Math.min(MAX_DAG_NODES, Math.floor(parallel)))`);
- `export function dagIsTerminal(plan: DagPlan, statuses: DagStatuses): boolean` —
  все узлы имеют терминальный статус (`succeeded|failed|blocked|interrupted`; отсутствие = pending);
- `export function dagParentsContext(plan: DagPlan, node: PlanNode, textOf: (id: string) => string): string` —
  секции в порядке `node.dependsOn`: `## <id>\n\n<text.trim()>`; пустой/отсутствующий
  текст родителя пропускается; секции соединяются `\n\n`; пустой результат — `""`;
- `export function planNodeToStep(node: PlanNode): PipelineStepDef` —
  `{ id: node.id, agent: node.agent ?? "join", task: node.task ?? "",
  permissions: node.mode === "analyze" ? READ_ONLY_RULES : undefined,
  gate: node.mode === "change", requireChanges: node.mode === "change" }`.

Тесты (добавить в `src/__tests__/v2/pipeline-dag.test.ts`): ready-set корней и детей;
blocked-пропагация транзитивно (внук failed-родителя); независимая ветка не блокируется;
wave: 4 ready analyze при parallel=3 → 3, затем 1; ready change → только он даже при
ready analyze; terminal; dagParentsContext порядок/пропуск пустых/пустой; planNodeToStep
для analyze (READ_ONLY_RULES, без gate), change (gate+requireChanges), concat (agent "join").

### Зависимости и деградация
Нужна C1. Откат: удалить добавленные функции и тесты.

### Как проверить?
`npm run typecheck && node --import tsx --test src/__tests__/v2/pipeline-dag.test.ts` → exit 0.

## C3. DAG-прогон в pipeline.ts: волны, join, change-соло, fail-closed, resume, стоимость, артефакты

- Type: exploratory
- Status: done
- Files: src/v2/types.ts, src/v2/pipeline.ts, src/__tests__/v2/pipeline-dag-run.test.ts
- Read: src/v2/pipeline.ts:31-80,140-360,490-560,740-975; src/v2/pipeline-dag.ts; src/v2/planner.ts:230-239; src/__tests__/v2/pipeline.test.ts:30-140

### Зачем?
Основной контур кирпича 2 (A2-A7, A9).

### Что?
1. `types.ts`: `RunState.dag?: { goal: string; nodes: PlanNode[]; parallel: number }`;
   `RunState.nodeStatus?: Record<string, DagNodeStatus>`.
2. `RunPipelineOptions.dag?: { goal: string; nodes: PlanNode[]; parallel?: number }`.
3. В `runPipeline` после создания/загрузки `state` и существующих preflight/mission-проверок:
   если `options.dag` или `options.resume?.dag` → DAG-ветка (`runDag` внутри `pipeline.ts`),
   иначе существующий линейный код без изменений. В DAG-ветке:
   - план = `options.dag ?? state.dag` (resume сохраняет свои nodes/parallel; parallel дефолт 3);
     `state.plan` не используется; если `plan.json` ещё нет — записать `{goal, nodes}` (как `pipeline.ts:514-524`);
   - `const steps = plan.nodes.map(planNodeToStep)`; индекс узла = индекс в `plan.nodes`;
   - `nodeStatus`: из `state.nodeStatus ?? {}`; отсутствующий статус = pending;
     исполнения ищутся в `state.steps` по `stepId === node.id` (не по индексу);
     при resume существующее исполнение с `status:"succeeded"` и `nodeStatus[id]==="succeeded"`
     пропускается без вызова executor (событие `step-skip`);
   - цикл: `statuses = dagPropagateBlocked(plan, statuses)`; если `dagIsTerminal` → выход;
     `wave = dagSelectWave(plan, statuses, parallel)`; если `wave` пуст → выход;
     `await Promise.all(wave.map(runNode))`;
   - `runNode(node)`: для `join:"concat"` — без executor: текст = `dagParentsContext(...)`
     по артефактам родителей, синтетический `StepExecution` (`stepId:id`, `agent:"join"`,
     `sessionID:""`, `status:"succeeded"`, `text`, `transcript:""`, `cost:0`, `costKnown:true`,
     `startedAt/endedAt` ISO, `durationMs:0`, `permissionDecisions:[]`), запись артефакта
     `step-<id>.md`, `nodeStatus[id]="succeeded"`, `saveRunState`, события `step-start`/`step-end`;
     для остальных: промпт = `compileTemplate(step.task, { task: options.task,
     prev: dagParentsContext(plan, node, id => текст артефакта/исполнения родителя),
     diff: collectDiff(state.workDir) })`; для корня `prev` = `state.planner?.text ?? ""`;
     вызвать существующий `runStep` (переиспользовать замыкание; допускается добавить
     параметры: имя артефакта и флаг in-node budget check) с `carriedCost` из существующего
     исполнения узла (по `stepId`); после результата: `state.steps[index] = result`
     (индекс = индекс узла в плане), `nodeStatus[id] = result.error === "run interrupted"
     ? "interrupted" : result.status`, артефакт `step-<id>.md` (`-attempt-N.md` при ретраях
     gate — параметризовать имя в `writeStepArtifact`/`runStep`, линейный путь не менять),
     `saveRunState`, события;
   - серверная запись состояния: коммит результата делает сам `runNode` сразу после await
     (индексы узлов различны; JS-однопоточность — один писатель `run.json`);
   - mission-gate перед change-узлом: та же проверка `findLoadBearingBlockers`, что в
     `pipeline.ts:904-921`; при блокере — `finish("waiting", ...)` (как сегодня);
   - после каждой завершённой волны: `saveRunState`; если `options.maxCost !== undefined`:
     `!isRunCostKnown(state)` → `finish("failed", "cost is unknown; --max-cost cannot be enforced safely")`;
     `totalCost(state) >= options.maxCost` → `finish("failed", "cost cap reached after wave: ...")`;
     в DAG-ветке внутри `runStep` проверки `options.maxCost` отключить (флаг), но
     `preflightCostCap` в начале `runPipeline` остаётся;
   - fail-closed: после волны `dagPropagateBlocked`; если есть узел `failed`/`blocked` —
     независимые ветки доигрываются до терминала (`dagIsTerminal`), затем
     `finish("failed", ...)` с перечислением failed и blocked id; при abort/cигнале —
     узлы в полёте получают `interrupted`, `finish("interrupted", "run interrupted")`;
     если все узлы `succeeded` — `finish("succeeded")` как сегодня (apply дальше в cli);
     блокированные узлы сессий не запускают и артефактов не пишут;
   - `writeRunSummary`: для DAG перечислить все узлы: `id`, статус (`nodeStatus`),
     стоимость, имя артефакта; линейный вывод не менять.
4. Тесты `src/__tests__/v2/pipeline-dag-run.test.ts` (FakeExecutor по образцу
   `pipeline.test.ts:34-121`; git-репозиторий в tempDir как в `baseOptions`):
   - 3 параллельные analyze-ветки + synthesize: `max concurrent === 3` (счётчик внутри
     FakeExecutor с задержкой/барьером), 4-я ready-ветка ждёт; synthesize вызван один раз
     после всех, в промпте есть `## <parent-id>` и тексты родителей в порядке dependsOn;
     артефакты `step-<id>.md`; `run.md` перечисляет узлы; retry не требуется;
   - concat-узел: executor не вызывается для него, артефакт = конкатенация, cost=0;
   - change-соло: готовый change идёт один (`max concurrent === 1`, analyze рядом не
     стартует), два change-узла строго последовательны; gate-ретрай change (checks с
     падающей/проходящей командой — как в `pipeline.test.ts`);
   - fail-closed: ветка A падает (`failed`), её потомок `blocked` (0 вызовов), ветка B
     успешна, run `failed`, в отчёте/`state.error` есть id failed/blocked;
   - resume: после провала/abort повторный `runPipeline({resume: state})` не вызывает
     executor для `succeeded`, повторяет `failed`/`interrupted`, снимает `blocked` после
     успеха родителя; `state.nodeStatus` ключи — id;
   - стоимость: cost по узлам в `run.json`; `--max-cost` мал → между волнами `failed`
     (следующая волна не стартует); без стоимости → `cost=unknown` в выводе/сводке;
   - невалидный DAG до `runPipeline` не доходит (валидация C1/CLI).
5. Проверь, что существующий `pipeline.test.ts` проходит без правок.

### Зависимости и деградация
Нужны C1, C2. Риск: большой файл `pipeline.ts` — не ломать линейный цикл; при
неуверенности выносить DAG-функции вниз файла отдельным блоком. Откат: git checkout
`src/v2/pipeline.ts`, `src/v2/types.ts`, удалить тест.

### Как проверить?
`npm run typecheck && node --import tsx --test src/__tests__/v2/pipeline.test.ts src/__tests__/v2/pipeline-dag.test.ts src/__tests__/v2/pipeline-dag-run.test.ts` → exit 0.

## C4. CLI: `--from-plan` с DAG, `--dag-parallel`, resume DAG-прогона

- Type: exploratory
- Status: done
- Files: src/v2/cli.ts, src/__tests__/v2/cli-pipeline-dag.test.ts
- Read: src/v2/cli.ts:143-330,580-610,690-760,880-960,3410-3500,3650-3680; src/__tests__/v2/cli-pipeline.test.ts:1-70; SPEC.md D1, D5, D8

### Зачем?
Пользователь может подать DAG-план и cap (A1, A8, A9).

### Что?
1. `CliOptions.dagParallel?: number`; разбор `--dag-parallel <n>` рядом с `--team-parallel`
   (`cli.ts:585`): целое 1..5, иначе `CliInputError` с текстом про 1..5; строка в help.
2. `--from-plan <file>`: `readPlanFile` → `parsePlanDocument(raw, agents)` (после
   `loadAgents`; при этом структурную валидность DAG (`validateDagPlan(raw)` без agents)
   проверять ДО создания клиента/поиска сервиса, чтобы невалидный граф падал без
   обращения к сервису — как preflight `pipelineAgents` в `cli-pipeline.test.ts`);
   - `kind:"steps"` → существующее поведение (`planToSteps`, `initialPlan`);
   - `kind:"dag"` → `dag = plan`, `dagParallel = options.dagParallel ?? 3`,
     `if (!task) task = plan.goal`, `steps = []`; preflight cost по моделям агентов узлов
     (через существующий `modelFor`/`preflightCostCap`, как для steps).
3. `--dag-parallel`: допустим только если план DAG (`--from-plan` с `nodes`) и не
   `--resume`; иначе `CliInputError` до сессий. Для `--resume` DAG-прогона флаг запрещён
   (берётся `state.dag.parallel`).
4. Resume: если загруженный `state?.dag` есть — не строить steps из `state.plan`
   (`cli.ts:3413-3421`), передать resume в `runPipeline` как сегодня; `runPipeline`
   сам возьмёт `state.dag`.
5. Передача в `runPipeline`: `dag: dag ? { goal: dag.goal, nodes: dag.nodes, parallel } : undefined`.
   Комбинации-запреты не ослаблять (`--from-plan` + `--resume` и т.п. — как сегодня).
6. Тесты `src/__tests__/v2/cli-pipeline-dag.test.ts` (spawn CLI как в
   `cli-pipeline.test.ts:14-30`, без живого сервиса):
   - невалидный DAG (`--from-plan bad.json` с циклом/неизвестным ключом) → exit 1,
     сообщение валидации, в stderr нет упоминания service/session;
   - `--dag-parallel 0`, `7`, `abc` → exit 1;
   - `--dag-parallel 3` без DAG-плана (например `--pipeline build`) → exit 1 до сервиса;
   - `--from-plan` с обоими `steps` и `nodes` → exit 1 до сервиса;
   - валидный линейный `--from-plan` (steps) идёт прежним путём (ошибка сервиса, а не
     валидации) — как в существующих cli-тестах.

### Зависимости и деградация
Нужны C1-C3. Не менять поведение остальных флагов. Откат: git checkout `cli.ts`, удалить тест.

### Как проверить?
`npm run typecheck && node --import tsx --test src/__tests__/v2/cli-pipeline-dag.test.ts src/__tests__/v2/cli-pipeline.test.ts src/__tests__/v2/cli-mission.test.ts` → exit 0.

## C5. Docs, инварианты, память и закрытие задачи

- Type: mechanical
- Status: done
- Files: invariants/pipelines.md, src/v2/docs/pipelines.md, src/v2/docs/operations.md, DESIGN-LONG-HORIZON.md, INDEX.md, BACKLOG.md, STATUS.md, tasks/2026-12-23-pipeline-dag/, knowledge/patterns.md (если урок уместен)
- Read: invariants/pipelines.md; src/v2/docs/pipelines.md; DESIGN-LONG-HORIZON.md:605-616; INDEX.md §Задачи; BACKLOG.md

### Зачем?
Инварианты и доки не отстают от поведения (A10); задача закрывается с evidence и очередью.

### Что?
1. `invariants/pipelines.md`: новый инвариант (следующий свободный C-номер) «Pipeline DAG»:
   валидация fail-closed до сессий; analyze read-only; cap 1..5; change-соло; concat —
   код без сессии, synthesize — отдельный analyze-узел (не LLM-агрегация вердиктов);
   состояние по id + resume; артефакты `step-<id>.md`; стоимость по узлу и лимит между
   волнами; линейные планы без изменений; в «Проверено» — новые test-файлы.
2. `src/v2/docs/pipelines.md`: раздел про DAG-план (`--from-plan` с `nodes`,
   `--dag-parallel 1..5`, пример `{goal, nodes}`, статусы/артефакты/resume, границы).
3. `DESIGN-LONG-HORIZON.md`: отметить кирпич 2 §10.3 как закрытый (дата, где evidence/
   SPEC), не переписывая дизайн.
4. `INDEX.md` §Задачи: строка `tasks/2026-12-23-pipeline-dag/`; `BACKLOG.md` §Сейчас —
   последняя закрытая `2026-12-23-pipeline-dag`, §Следующее — пункт 2 очереди
   (peer-sharing 2.1); `STATUS.md` — итог, evidence, что не проверено/риски.
5. `knowledge/patterns.md` — короткий урок (если есть что фиксировать: «aggregate вердикта —
   код, synthesize текста — отдельный validate-шаг», «concat join не тратит сессию»).
6. Архив: перенести SPEC.md/PLAN.md в `tasks/2026-12-23-pipeline-dag/` (рядом STATUS.md,
   evidence-файлы `.context/pipeline-dag-2026-12-23/`).

### Зависимости и деградация
Только после `verifier` VERDICT pass. Откат: git checkout доков.

### Как проверить?
`npm run typecheck && npm test` → exit 0; проверка grep: инвариант упоминает новые тесты;
`git status` — только ожидаемые файлы.

## C6. Follow-up после ревью 53591c7: null-safe CLI-сводка, валидация, preflight

- Type: mechanical
- Status: done
- Files: src/v2/cli.ts, src/v2/pipeline-dag.ts, src/__tests__/v2/pipeline-dag.test.ts, src/__tests__/v2/cli-pipeline-dag.test.ts, src/__tests__/v2/pipeline-dag-run.test.ts, tasks/2026-12-23-pipeline-dag/PLAN.md
- Read: `.context/deus-review-53591c7/final-review.md`; src/v2/cli.ts:1322-1419,3360-3390,3525-3556; src/v2/pipeline-dag.ts:70-260; src/__tests__/v2/cli-pipeline-dag.test.ts; src/__tests__/v2/pipeline-dag.test.ts; src/__tests__/v2/pipeline-dag-run.test.ts

### Зачем?
Закрыть Major (падение `printHumanResult` на resumed DAG state с `null`-слотами) и Minor валидации/preflight из ревью коммита 53591c7: дубли `dependsOn`, `join` у `change`, preflight neither steps/nodes и `--dag-parallel` с linear steps до сервиса.

### Что?
1. `src/v2/cli.ts:1415`: `state.steps.flatMap((step) => step.gate?.warnings ?? [])` → `state.steps.flatMap((step) => step?.gate?.warnings ?? [])`.
2. `src/v2/pipeline-dag.ts` (после проверки self-зависимости):
   - дубли id в `dependsOn`: `new Set(dependsOn).size !== dependsOn.length` → `throw new Error(`${where}.dependsOn must not contain duplicate ids`)`;
   - `join` у `change`: существующую ошибку для `concat` (`join "concat" is only allowed for mode "analyze"`) сохранить; добавить для `synthesize`: при `join === "synthesize" && raw.mode !== "analyze"` → `throw new Error(`${where}.join "synthesize" is only allowed for mode "analyze"`)`.
3. `src/v2/cli.ts`, structural preflight в `if (options.fromPlan !== undefined)` (сейчас ~3365-3385): для объекта-плана до `createOpenCodeRuntime`:
   - оба `steps`+`nodes` → прежняя `CliInputError("plan must contain either steps or nodes, not both")`;
   - `nodes` есть → `validateDagPlan(raw)` (как сейчас);
   - ни `steps`, ни `nodes` → `CliInputError("plan must contain either steps or nodes")`;
   - `steps` есть и `options.dagParallel !== undefined` → `CliInputError("--dag-parallel requires a DAG plan (--from-plan with nodes)")`.
   Линейный `--from-plan` без `dagParallel` и остальное поведение не менять; поздние guard'ы оставить.
4. Тесты:
   - `pipeline-dag.test.ts`: негативный кейс `dependsOn: ["a","a"]` → `/dependsOn must not contain duplicate ids/`; кейс `change` + `join:"synthesize"` (2 родителя) → `/join "synthesize" is only allowed for mode "analyze"/`; существующий тест concat+change остаётся зелёным.
   - `cli-pipeline-dag.test.ts`: `{goal}` без `steps`/`nodes` через `--from-plan` → exit 1, `/plan must contain either steps or nodes/`, `assertNoService`; в тесте `--dag-parallel` на linear steps добавить `assertNoService(result.stderr)`.
   - `pipeline-dag-run.test.ts`: в тесте fail-closed (blocks descendants) после прогона загрузить состояние через `loadRunState(projectDir, runId)` (JSON превратит дыры в `null`) и вызвать `printHumanResult` (импорт из `../../v2/cli.ts`) с перехватом `console.error` → не должно бросать, в выводе есть `error:`. Плюс проверить, что в тесте волн `executor.inputs.every((input) => input.timeoutMs === timeoutMs)` (например 1000).
5. Не менять прочие файлы и поведение; отчёт вернуть списком правок и команд.

### Зависимости и деградация
Независима от C1–C5. Откат: `git checkout HEAD -- <изменённые файлы>`.

### Как проверить?
`npm run typecheck && node --import tsx --test src/__tests__/v2/pipeline-dag.test.ts src/__tests__/v2/pipeline-dag-run.test.ts src/__tests__/v2/cli-pipeline-dag.test.ts` → exit 0.

## C7. Синк инвариантов, сводных карт и STATUS после C6

- Type: mechanical
- Status: done
- Files: invariants/pipelines.md, SYSTEM_INVARIANTS.md, src/v2/README.md, src/v2/docs/pipelines.md, tasks/2026-12-23-pipeline-dag/STATUS.md, tasks/2026-12-23-pipeline-dag/PLAN.md
- Read: PLAN.md C5/C6; `.context/deus-review-53591c7/final-review.md`; `.context/deus-review-53591c7/c6-verification.md` (или `/mnt/disk-e/vibecoding/.context/deus-review-53591c7/c6-verification.md`); текущие invariants/pipelines.md:53-75; src/v2/docs/pipelines.md:205-235; SYSTEM_INVARIANTS.md:10-16; src/v2/README.md:99-105; STATUS.md

### Зачем?
Закрыть доковый дрейф из ревью 53591c7 (Minor 1/4) и отразить C6 в инвариантах/доках/STATUS: C25 и pipelines.md должны описывать отклонение дублей `dependsOn`, `join` только у `analyze` (включая synthesize) и preflight `neither steps/nodes` / `--dag-parallel` с linear steps до сервиса; сводные карты — знать про C25/DAG.

### Что?
1. `invariants/pipelines.md` (C25, первая **Rule**): заменить «`join:"concat"` only for `mode:"analyze"`» на «`join` (both `concat` and `synthesize`) only for `mode:"analyze"`»; добавить «no duplicate/unknown `dependsOn`»; в **Check** можно оставить существующее, но правило должно упоминать `duplicate ids` (слово `duplicate` обязательно). Не менять остальные C-инварианты.
2. `SYSTEM_INVARIANTS.md:13` строка Pipelines: дописать `, C25 DAG fan-out/resume` (слово `C25` обязательно).
3. `src/v2/README.md:103`: в строке `pipelines.md` добавить упоминание DAG (`--from-plan` с `nodes`, `--dag-parallel`) — слово `DAG` обязательно.
4. `src/v2/docs/pipelines.md` (раздел про DAG, ~211-218): в список ошибок валидации добавить «дубли `dependsOn`» и «`join` допустим только у `analyze`-узла (оба вида; у `change` — ошибка)»; отметить, что документ без `steps`/`nodes` и `--dag-parallel` с линейным планом отклоняются до сервиса. Остальной текст не переписывать.
5. `tasks/2026-12-23-pipeline-dag/STATUS.md`:
   - шапка: `status: done (verified; base commit 53591c7; follow-up C6/C7 uncommitted — no owner commit command)`;
   - в «Итог» добавить пункт про C6: null-safe `printHumanResult` на resumed DAG state, отклонение дублей `dependsOn` и `join` у `change`, preflight `neither steps/nodes`/`--dag-parallel` до сервиса; C7 — синк доков/инвариантов;
   - таблица Evidence: A1 дополнить C6-кейсами (дубли `dependsOn`, `synthesize` у change) без выдуманных чисел; A2 уточнить «каждый вход executor получает `timeoutMs` (unit-проверка)»; A9 заменить на `npm run typecheck` → 0, `npm test` → 0, `2033/2033` (verifier C6); A10 дополнить C6/C7;
   - «Gate и verifier»: добавить `card-gate C6: PASS (.context/card-gate-C6.log)`, `verifier C6: VERDICT pass` + путь к `c6-verification.md` (см. актуальный путь выше); C7 gate отметить после проверки;
   - «Артефакты»: заменить «Коммит не делался» на «Коммит 53591c7 (brick 2); follow-up C6/C7 не закоммичены (нет команды владельца)»; отчёты ревью — `.context/deus-review-53591c7/` (если путь вне проекта, написать `vibecoding/.context/deus-review-53591c7/`).
   Сохранить честные остаточные риски (живой LLM-прогон, mission-gate без unit-теста, cosmetic run.md blocked artifact).
6. В `PLAN.md` C7: поставить `Status: done` (C6 уже done). Других правок плана нет.

### Зависимости и деградация
Нужны C6 и его verifier pass. Откат: `git checkout HEAD -- invariants/pipelines.md SYSTEM_INVARIANTS.md src/v2/README.md src/v2/docs/pipelines.md tasks/2026-12-23-pipeline-dag/STATUS.md` (PLAN/SPEC не откатывать).

### Как проверить?
`grep -q "C25" SYSTEM_INVARIANTS.md && grep -q "DAG" src/v2/README.md && grep -q "duplicate" invariants/pipelines.md && grep -q "дубли" src/v2/docs/pipelines.md && git diff --check` → exit 0.

## Покрытие acceptance

| ID | Карточки |
|---|---|
| A1 | C1, C4 |
| A2 | C2, C3 |
| A3 | C2, C3 |
| A4 | C3 |
| A5 | C2, C3 |
| A6 | C3 |
| A7 | C3 |
| A8 | C1, C4 |
| A9 | C3, C4 (gate + полный `npm test`) + verifier |
| A10 | C5 |

## Порядок и лимиты

- C1 → gate → C2 → gate → C3 → gate → C4 → gate → полный `npm test` → `verifier` (свежая
  сессия) → C5 → финальный gate/`verifier` по docs → отчёт владельцу.
- Один писатель в дереве; на карточку — не больше двух попыток (первая + один rework).
- Коммит/пуш — только по явной команде владельца.

## C8–C11. Follow-up после ревью 2026-12-23 (Status: done)

- C8 (mechanical, done): `src/v2/pipeline.ts`, `src/__tests__/v2/pipeline-dag-run.test.ts` — abort приоритетнее `--max-cost`; равенство cap на финальной волне не валит завершённый прогон; 3 теста.
- C9 (mechanical, done): `src/v2/pipeline-dag.ts`, `src/__tests__/v2/pipeline-dag.test.ts` — лимит `task ≤ 4000` для `join:"concat"`; 1 тест.
- C10 (mechanical, done): `src/__tests__/v2/pipeline-dag-run.test.ts` — unit-тест mission-gate в DAG-ветке.
- C11 (mechanical, done): `SPEC.md` (D5), `STATUS.md`, `BACKLOG.md`, `PLAN.md` — синхронизация после ревью.
- Проверки: `npm run typecheck` → 0; `npm test` → 0, 2038/2038; `card-gate` C8/C9/C10 PASS.
