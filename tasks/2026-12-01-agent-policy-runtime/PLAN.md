# PLAN: runtime-поведение `workspace` и `budget`

> Задача: `SPEC.md` (2026-12-01), статус `implemented`
> Порядок: строго C1 → C4
> Review #1: **fail**, M1–M8 закрыты (`.context/plan-review-report.md`)
> Review #2: **fail**, закрыты тестовые пробелы M2/M3/M5/M8 и Minor
> (`.context/plan-review-report-2.md`)
> Review #3: **pass** (`.context/plan-review-report-3.md`)
> Evidence: `.context/code-verification-report-agent-policy-runtime.md`

## Design brief

### Состояние

Новых фаз нет. Бюджетный стоп — `kind: "error"` в `executeStackStep`, который
существующие call-site'ы превращают в `failed`, как `--max-cost`.

Новые данные — один опциональный блок в чекпоинте:

```
StackCore.agentUsage?: Record<string, {
  cost: number        // сумма cost состоявшихся попыток этого агента
  costKnown: boolean  // false, если хоть одна его попытка неизвестна (липко)
  sessions: number    // число открытых сессий, включая ретраи и эскалации
}>
```

Правила учёта (лечат перезапись шага при эскалации):

| Событие | `cost` | `costKnown` | `sessions` |
|---|---|---|---|
| попытка дошла до сессии и вернула результат | `+= result.cost` | `&&= isCostKnown(result)` | `+= 1` |
| попытка упала до `session.create` (плохой workspace, отказ клиента) | `+= 0` | не меняется | не меняется |
| legacy-чекпоинт без реестра | `+= cost + priorCost` | `&&= isStepCostKnown` | `+= attempt ?? 1` |

`priorCost` в реестр не добавляется: он уже был учтён, когда предыдущая попытка
выполнялась. Именно поэтому `recordAgentUsage` использует `isCostKnown`, а не
`isStepCostKnown` — второй подмешивает знание чужого `priorCost` и отравляет
платного агента после эскалации локала.

Писатель один — `executeStackStep`, до `persistRunState`. Legacy-реестр
собирается один раз в начале `runStack` и предупреждает через `onLog`.

### Инварианты и где проверяются

| Инвариант | Проверка |
|---|---|
| cwd сессии лежит внутри `workDir` после `realpath`, каталог существует | `resolveSessionDirectory` (все ветки, включая inherit) + тесты |
| WorkspaceError до сессии = `cost: 0`, `costKnown: true`, `sessionID: ""` | `executor.test.ts`: `session.create` не вызван, стоимость нулевая |
| `read-only` не обходится через `deny *` + `allow` | предикат «есть хотя бы один `edit … allow`»; тест на resolver-overlay |
| step-level `workspace` сильнее реестра | `apply.ts` передаёт `{ kind: "inherit" }`; apply-тест |
| агентский лимит не поднимает потолок прогона | `clampBudget`; тест $0.5 при `--max-cost 0.2` |
| расход атрибутируется фактическому агенту попытки | реестр до перезаписи; тест эскалации (локал $0.1 / платный $0.2) |
| неизвестная стоимость не пропускается | липкий `costKnown=false` → стоп до сессии |
| `maxSteps` считает только открытые сессии | инкремент под `if (result.sessionID)`; тест pre-session ошибки |
| legacy-чекпоинт работает, предупреждение видно | `agentUsage` опционален; тест с захватом `onLog` |
| артефакты legacy не меняются | `- Cwd:` только при path-workspace |

### Границы

- `workspace.ts` (новый) — `isWriteStep`, `resolveSessionDirectory`.
- `executor.ts` — `workspaceFor`, step-override, preflight внутри `try`,
  `cwd` в результате, стоимость 0 для pre-session ошибки.
- `types.ts` — `StepExecution.cwd?` и `PipelineStepDef.workspace?`.
- `pipeline.ts` — условная строка `- Cwd:`.
- `apply.ts` — resolver-шаг объявляет `workspace: { kind: "inherit" }`.
- `stack.ts` — `agentUsage`, `budgetFor`, `onLog`, проверки.
- `registry.ts` — `agentPolicies(registry)` (сеам для проводки), `clampBudget`
  переиспользуется.
- `cli.ts` — прокидывает политики в executor и stack, логирует пропуски.
- `team.ts`, `board.ts`, `swarm.ts`, `lead.ts`, verify/block — без изменений.

### Альтернативы

| Вопрос | Выбрано | Почему не иначе |
|---|---|---|
| Источник расхода агента | отдельный `agentUsage` | вывод из `state.steps` врёт при эскалации |
| Где проверять бюджет | `executeStackStep` | единственная воронка stack-сессий; в executor нет состояния прогона |
| Где применять workspace | executor + step-override | одна точка для stack/legacy, а runner-owned шаги (apply) не ломаются |
| `read-only` на write-шаге | fail-fast | тихий игнор делает поле ложью, enforce ломает карточку без объяснения |
| `workspace` в team | не в этой задаче | свой executor и своя работа с worktree; подмешивать без проверки — риск |
| Тест проводки | чистая `agentPolicies` | `cli-*.test.ts` спавнят реальный CLI, seam для инъекции нет |

### Бюджет сложности

- Не добавляем CLI-флаги, фазы, статусы, артефакты (кроме одной условной строки).
- Не вводим ACL по путям, наследование бюджета, жёсткий post-session потолок.
- legacy pipelines получают workspace через общий executor; team — отдельной
  задачей (свой executor), бюджет в обоих — нет.

---

## C1. `workspace` → cwd сессии и preflight прав

Type: mechanical
Files: `src/v2/workspace.ts` (новый), `src/v2/executor.ts`, `src/v2/types.ts`,
`src/v2/pipeline.ts`, `src/v2/apply.ts`, `src/__tests__/v2/workspace.test.ts`
(новый), `src/__tests__/v2/executor.test.ts`, `src/__tests__/v2/pipeline.test.ts`,
`src/__tests__/v2/apply.test.ts`

### Зачем?

`workspace: <path>` и `workspace: read-only` валидируются, но не действуют:
сессия стартует в корне прогона, права даёт только роль. Конфиг врёт.

### Что?

- `workspace: services/api` → `session.create` получает
  `location.directory = <workDir>/services/api`.
- `inherit` (нет поля или `.`) → `workDir`.
- `read-only` у агента на write-шаге → `failed` до `session.create`.
- `read-only` на read-only шаге → без изменений.
- `step.workspace` переопределяет реестр; apply-resolver объявляет `inherit`.
- Step-артефакт получает `- Cwd:` только для path-workspace.

### Как?

1. `workspace.ts`:
   - `isWriteStep(step)` — read-only **только** если в overlay есть
     `edit * deny` и нет ни одного `edit allow/ask` и `shell allow/ask`.
     `permissions: undefined`, `[]`, частичный overlay, `edit ask`, `shell allow`
     — write-enabled.
   - `resolveSessionDirectory(workDir, workspace)` — валидирует `workDir`
     (`realpath` + `stat`) во всех ветках, но возвращает исходный `workDir`
     для `inherit`/`read-only`, чтобы symlinked workDir не менял артефакты;
     для `path` — `path.resolve`, `realpath`, проверка вложенности и
     `isDirectory`. `WorkspaceError` содержит агента (передаётся вызывающим),
     путь и причину.
2. `types.ts`: `PipelineStepDef.workspace?: AgentWorkspace`;
   `StepExecution.cwd?: string`.
3. `executor.ts`:
   - опция `workspaceFor?: (agent: string) => AgentWorkspace | undefined`;
   - политика = `input.step.workspace ?? workspaceFor?.(input.step.agent)`
     (step override сильнее реестра, порядок закреплён тестом);
   - внутри `try`, до `session.create`: резолв каталога и проверка
     `read-only` + `isWriteStep` (ошибка оборачивается с именем агента и шага);
   - `location: { directory }`; `result.cwd` задаётся только при
     `policy.kind === "path"`, а не сравнением строк;
   - в `catch`, если `sessionID === ""`, вернуть `cost: 0`, `costKnown: true`
     (трат не было, иначе preflight-ошибка навсегда отравляет `--max-cost`).
4. `pipeline.ts`: `- Cwd:` между `Session` и `Attempt`, только при `result.cwd`.
5. `apply.ts`: resolver-шаг получает `workspace: { kind: "inherit" }`.

### Зависимости и деградация

- Зависит от `AgentWorkspace` из `registry.ts` (тип есть).
- Читает ФС; если `workDir` исчез — ошибка до сессии и в `inherit`-ветке.
- Симлинк наружу — hard fail; каталоги не создаём (non-goal).
- Откат: убрать опцию, поле шага и файл — поведение прежнее.

### Как проверить?

- `workspace.test.ts`: `inherit`/`read-only` → исходный `workDir` (включая
  symlinked workDir); `sub/dir`; нет каталога; файл вместо каталога; `..`;
  симлинк наружу; `isWriteStep` для `undefined`, `[]`, `READ_ONLY_RULES`,
  `deny *` + `allow`, `edit ask`, `shell allow`.
- `executor.test.ts` (fake client), четыре ветки:
  1. ошибка пути → `session.create` не вызван, `sessionID: ""`, `cost: 0`,
     `costKnown: true`, сообщение содержит агента и путь;
  2. `workspace: read-only` + шаг без overlay → `failed`, `session.create` не
     вызван, сообщение содержит агента и шаг;
  3. `workspace: read-only` + `READ_ONLY_RULES` → сессия создана;
  4. `step.workspace = { kind: "inherit" }` при `workspaceFor` → path `A` →
     `location.directory === workDir`; обратный случай — `step.workspace` path
     побеждает `workspaceFor` → `A`.
- `pipeline.test.ts`: артефакт с `cwd` содержит `- Cwd:`, без `cwd` — не
  содержит.
- `apply.test.ts`: resolver получает `workspace: inherit` даже если у `build`
  в политике есть путь.
- `node --import tsx --test src/__tests__/v2/workspace.test.ts
  src/__tests__/v2/executor.test.ts src/__tests__/v2/pipeline.test.ts
  src/__tests__/v2/apply.test.ts` — 0.

---

## C2. `budget` → реестр расхода и остановка прогона

Type: exploratory
Files: `src/v2/stack.ts`, `src/__tests__/v2/stack.test.ts`

### Зачем?

`budget.maxCost`/`maxSteps` не ограничивают ничего. Общий `--max-cost` не умеет
«этому агенту не больше $0.3», а эскалация перезаписывает запись шага, поэтому
вывод расхода из `state.steps` приписывает траты локала платному.

### Что?

- `maxCost` — накопленный лимит агента, эффективный = `min(agent, runCap)`.
  Перед сессией: `>=` → `failed` с
  `agent budget reached before <step>: <agent> ~$X >= $cap`.
- Неизвестная стоимость → `failed` до сессии:
  `agent cost is unknown for <agent>; budget cannot be enforced safely`.
- `maxSteps` — открытые сессии: `agent step limit reached before <step>:
  <agent> N >= N`.
- `RunStackOptions.onLog` + предупреждение о legacy-реестре.
- Реестр пишется после каждой состоявшейся попытки и чекпоинтится.

### Как?

1. `stack.ts`:
   - `export interface AgentUsage { cost: number; costKnown: boolean; sessions: number }`.
   - `StackCore.agentUsage?: Record<string, AgentUsage>`; в `assertStackState`
     проверять `isRecord(agentUsage)`, `typeof cost === "number" &&
     Number.isFinite(cost) && cost >= 0`, `typeof costKnown === "boolean"`,
     `Number.isInteger(sessions) && sessions >= 0`. Ключи не ограничиваются
     regex: проверяется только, что ключ не `__proto__`/`constructor`/
     `prototype`; реестр хранится в объекте с `Object.create(null)`, чтобы
     legacy-id с пробелом или unicode не ломал следующий resume.
   - `usageOf(state, agent)` → `Object.hasOwn` + дефолт
     `{ cost: 0, costKnown: true, sessions: 0 }`.
   - `RunStackOptions.onLog?: (message: string) => void` и
     `budgetFor?: (agent: string) => AgentBudget | undefined`.
   - `deriveAgentUsage(steps)` — legacy: `cost + priorCost`,
     `isStepCostKnown`, `sessions = Number.isInteger(attempt) ? attempt : 1`;
     ключи проходят ту же проверку, что и в чекпоинте.
   - `recordAgentUsage(state, result)` — по таблице из Design brief;
     `cost += result.cost ?? 0`, после записи `Number.isFinite` (иначе `NaN`
     пройдёт мимо бюджетного чека и упадёт только на resume).
   - В `executeStackStep` после `priorCost`, до `onProgress`:
     ```
     const usage = usageOf(state, step.agent);
     const budget = clampBudget(options.budgetFor?.(step.agent), options.maxCost);
     if (budget?.maxCost !== undefined) { !usage.costKnown → error; usage.cost >= maxCost → error }
     if (budget?.maxSteps !== undefined && usage.sessions >= maxSteps) → error
     ```
   - После `state.steps[index] = result` — `recordAgentUsage`, затем persist.
   - В начале `runStack` при resume без `agentUsage` — собрать и
     `options.onLog?.("agent usage rebuilt from legacy checkpoint; cost/sessions are approximate")`.
2. Тесты `stack.test.ts` (FakeExecutor уже умеет задавать cost):
   - $0.2 + $0.2, лимит $0.3 → третья сессия не стартует, причина с агентом;
     `run.md` содержит `agent budget`;
   - clamp: `--max-cost 0.2` при агентском $0.5;
   - `costKnown=false` у попытки → следующая не стартует;
   - `maxSteps: 1` при двух карточках;
   - pre-session ошибка (плохой workspace) не увеличивает `sessions` и не делает
     `costKnown=false`; исправленный каталог + resume стартует;
   - resume после бюджетного стопа: новая сессия не создана, причина та же;
   - эскалация с известными стоимостями: $0.1 локалу, $0.2 платному;
   - **эскалация с локальным unknown**: локал вернул `costKnown=false`, платный —
     `costKnown=true`; в реестре у локала unknown, у платного known, и
     следующая платная сессия стартует (это ловит возврат к
     `isStepCostKnown`);
   - legacy-чекпоинт без `agentUsage`: прогон идёт, `onLog` поймал предупреждение.

### Зависимости и деградация

- Зависит от C1 (pre-session `cost=0`), иначе тест про `sessions` невозможен.
- Внешних сервисов нет. `clampBudget` уже покрыт тестом.
- Откат: убрать проверки; поле остаётся игнорируемым.
- Риск: модель с неизвестной ценой останавливает агента после первой сессии —
  осознанный fail-closed; лимит мягкий по SPEC.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/stack.test.ts` — 0, все новые
  сценарии выше.
- `npm run typecheck` — 0.

---

## C3. Проводка из реестра в executor и stack

Type: mechanical
Files: `src/v2/registry.ts`, `src/v2/cli.ts`,
`src/__tests__/v2/registry.test.ts`, `src/__tests__/v2/executor.test.ts`

### Зачем?

Без проводки поля остаются мёртвыми. `cli-*.test.ts` спавнят реальный CLI и не
дают seam для инъекции, поэтому проводка тестируется чистой функцией, а не
end-to-end.

### Что?

- `agentPolicies(registry)` возвращает функции `workspaceFor`/`budgetFor` и
  список агентов, для которых записи нет.
- `cli.ts` передаёт их в `SessionExecutor` и `runStack`; отсутствие записи
  логируется один раз на агента: поля не применены. Список агентов — объединение
  stack-ролей и `steps.map(s => s.agent)` (для legacy), без `undefined` и
  дублей.

### Как?

1. `registry.ts`:
   ```
   export function agentPolicies(registry: AgentRegistry): {
     workspaceFor: (agent: string) => AgentWorkspace | undefined;
     budgetFor: (agent: string) => AgentBudget | undefined;
     missing: (agents: readonly string[]) => string[];
   }
   ```
   `missing` — уникальные агенты, которых нет в `registry.get`; `undefined` и
   пустые строки отфильтровываются.
2. `cli.ts` (главный путь, где уже есть `registry`, `stackAgents` и `steps`):
   - `new SessionExecutor(..., { workspaceFor })`;
   - `runStack({ ..., budgetFor, onLog: log })`;
   - один вызов `missing` на объединении:
     `STACK_ROLES.map(r => stackAgents[r])` + `implementerLocal` (если есть) +
     `steps.map(s => s.agent)`, затем одна строка лога на агента.
3. Тесты:
   - `registry.test.ts`: temp `.opencode/agents` с `workspace: sub` и
     `budget`, `agentPolicies` возвращает их; `missing` находит чужой id,
     не находит существующий, убирает дубли и `undefined`.
   - `executor.test.ts`: `workspaceFor` из `agentPolicies` + fake client —
     `session.create` получает `.../sub`, то есть цепочка «файл → реестр →
     политика → сессия» замкнута.
   - `registry.test.ts`: legacy-случай — `missing` на списке агентов
     `["build", "plan"]` без файлов возвращает оба, значит предупреждение
     покрывает и legacy-шаги.

### Зависимости и деградация

- Зависит от C1 (`workspaceFor`) и C2 (`budgetFor`, `onLog`).
- Глобальный агент без файла: предупреждение, поведение прежнее. Падения нет.
- Откат: убрать две строки в `cli.ts`; остальное не зависит.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/registry.test.ts
  src/__tests__/v2/executor.test.ts` — 0.
- `npm run typecheck` — 0.
- Ручная проверка: `npm run v2 -- --help` не меняется (новых флагов нет).

---

## C4. Документация и инварианты

Type: mechanical
Files: `src/v2/README.md`, `SYSTEM_INVARIANTS.md`, `ARCHITECTURE.md`,
`.context/next-steps-deus.md`

### Зачем?

README прямо говорит, что `workspace`/`budget` — «пока только данные». После
C1–C3 это неправда. `reports_to` остаётся метаданными, и это надо сказать явно,
иначе поле снова примут за работающее.

### Что?

- README:
  - «Что уже действует»: `workspace` — stack и legacy pipelines (cwd,
    read-only-конфликт, только из `.opencode/agents` рабочей директории);
    `budget` — только stack (накопленно, clamp к `--max-cost`, мягкий лимит,
    fail-closed на unknown).
  - «Что пока только данные»: только `reports_to`, с причиной (суб-оркестраторы)
    и ссылкой на глубину ≤ 2.
  - Team и apply-resolver явно вне области; следующий шаг — team.
  - Артефакты: `- Cwd:` для path-workspace.
- `SYSTEM_INVARIANTS.md`, новый C14:
  1. cwd сессии внутри `workDir`, проверка `realpath` до `session.create`;
  2. `read-only` на write-шаге — fail-fast, `allow/ask` важнее `deny *`;
     apply-resolver — runner-owned исключение, он вне этой проверки;
  3. агентский бюджет не поднимает потолок прогона и мягкий: одна сессия может
     перерасходовать; первая сессия на unknown-price модели — probe;
  4. `agentUsage` пишется до перезаписи шага, pre-session ошибка не двигает
     `sessions`/`costKnown`;
  5. `reports_to` — валидируемые метаданные без runtime-маршрута до
     суб-оркестраторов;
  6. `maxSteps` считает и `close`: лимит может остановить прогон на финальном
     шаге, это ожидаемо.
  Каждое правило со ссылкой на конкретный тест.
- `ARCHITECTURE.md`: `workspace.ts` и `agentUsage` одной строкой в таблице
  модулей/потока.
- `.context/next-steps-deus.md`: задача закрыта; team-бюджет и workspace —
  следующий кандидат.

### Зависимости и деградация

- Зависит от C1–C3: описываем только то, что работает.
- Расхождение ловится чтением diff и проверками ниже.

### Как проверить?

- `grep -n "пока только данные" -A 3 src/v2/README.md` — в этом месте нет
  `workspace`/`budget`, только `reports_to` с причиной.
- `grep -n "C14" SYSTEM_INVARIANTS.md` — шесть правил на месте, у каждого
  ссылка на тест.
- `git diff --check` — 0.
- `npm test -- --test-reporter=dot` — exit 0; число тестов берётся из вывода
  прогона и фиксируется в отчёте верификации, а не как порог в плане.

---

## По-человечески

Поля в шапке агента начинают делать то, что написано. Агент с
`workspace: services/api` реально работает в этом каталоге; если каталога нет
или путь вылезает за проект — прогон падает до старта. `workspace: read-only` у
того, кто должен писать, — ошибка конфига, а не тихий игнор.

`budget.maxCost` становится личным лимитом агента: потратил больше — прогон
останавливается с внятной причиной, как при общем `--max-cost`. Чтобы лимит не
врал, расход считается по каждому агенту отдельно, даже когда карточку после
локала подхватывает платная модель.

Платим новым полем в чекпоинте, небольшим модулем и одной строкой в артефакте.
Не делаем: workspace в team и apply-resolver, жёсткий потолок трат,
`reports_to`-маршрутизацию. Неизвестное: поведение лимита на модели с
неизвестной ценой проверит только live-прогон; unit-тесты показывают только
fail-closed.
