# Deus V2 runner

Детерминированный раннер автономных прогонов поверх OpenCode 2.x.

Он не поднимает свой сервер и не использует V1 SDK. Раннер подключается к общему
OpenCode-сервису через `@opencode/client`, создаёт отдельную сессию на каждый шаг,
сам отвечает на permission-запросы, проверяет результат командами проекта и
сохраняет чекпоинт после каждого шага.

## Требования

- OpenCode 2.x с запущенным сервисом (`opencode` уже работает; `Service.discover()` найдёт его).
- Node.js 20+ (проверено на Node 26).
- Git-репозиторий в целевом проекте (для изоляции в worktree; можно отключить `--no-worktree`).

## Быстрый старт

```bash
npm install
npm run v2:smoke
```

`smoke` проверяет связку «сервис → модель → сессия → ответ» без изменения проекта.

Прогон:

```bash
npm run v2 -- --cwd /path/to/project --pipeline build "Добавь multiply(a, b) в math.js и тест"
```

Ниже примеры записаны как `deus …`: это сокращение для `npm run v2 -- …`.

## Настройки проекта: `deus.json`

Файл лежит в корне проекта и читается автоматически. Флаги командной строки
перекрывают значения из файла.

```json
{
  "model": "opencode-go/hy4-flash-free#high",
  "modelProfile": "default",
  "stepModels": {
    "implement": "opencode-go/deepseek-v4.1-flash#high"
  },
  "pipelineAgents": {
    "review": "reviewer",
    "implement": "implementer"
  },
  "swarm": {
    "maxHandoffs": 3,
    "maxIterations": 8,
    "executionTimeoutMs": 900000,
    "nodeTimeoutMs": 120000
  },
  "timeoutSeconds": 900,
  "maxCost": 0.2,
  "pipeline": "build",
  "worktree": true,
  "merge": true,
  "baseline": true,
  "policy": ".deus/policy.json",
  "checks": {
    "test": "npm test",
    "typecheck": "npm run typecheck"
  }
}
```

Все поля необязательны. `checks` — именованные команды проверки; массив команд
склеивается через `&&`. Если `checks` нет, раннер ищет `test` в `package.json`.
Файл конфига должен быть закоммичен: `.deus/` целиком в `.gitignore`.

`modelProfile` принимает `default` или `local`. Профиль задаёт модели для ролей
`architect`, `planner`, `reviewer`, `implementer`, `verifier`; обычные `plan`/`build`
без role metadata сохраняют прежнюю модель. `stepModels` переопределяет модель
конкретного шага статического `build/fix/audit/direct`. Для `auto`, `--from-plan`
и динамических карточек `stack` он пока отклоняется, а не игнорируется.

Приоритет модели шага:

```text
--model → stepModels[step.id] → built-in/profile model → frontmatter агента → run model
```

Неизвестный step id и невалидная model reference отклоняются до первой сессии.
Фактическая модель каждого шага пишется в `run.json`, step artifact и `run.md`.

`pipelineAgents` — opt-in привязка шага к живому агенту: `{ stepId: agentId }`.
Step id, промпт, permissions, checkpoint и артефакты не меняются, меняется только
исполнитель. Привязка применяется после выбора пайплайна и до model resolver, поэтому
шаг берёт роль и frontmatter-модель нового агента. Ограничения:

- только шаги выбранного статического пайплайна; неизвестный step id — ошибка до
  первой сессии, а не молчаливое игнорирование;
- для `auto`, `--from-plan` и `stack` mapping отклоняется: у первых нет стабильных
  id до первой сессии, у stack роли задаются отдельно;
- для `direct` используйте `--agent`, mapping там отклоняется;
- mapped agent проверяется по live `agent.list` до project lock, worktree и первой
  сессии; неизвестный id — ошибка со списком доступных агентов;
- built-ins сами на `reviewer`/`verifier` не переключаются: без поля конфига
  поведение `build/fix/audit` прежнее, а review-шаги остаются advisory (исход
  прогона по-прежнему решает gate, а не текст ревью).

В команде карта применяется к задаче: `--model` → `board_tasks.model`
(`--board-model` при `add`) → модель агента из live `agent.list` → модель прогона.
Явный `--model` отключает override задачи и агента. `assignee` задачи — id агента;
неизвестный assignee и невалидная модель падают до claim и первой сессии.

## Пайплайны

| Пайплайн | Шаги | Когда |
|---|---|---|
| `build` | `plan` → `implement` → `review` | Новая фича или изменение |
| `fix` | `investigate` → `fix` → `verify` | Баг с неизвестной причиной |
| `audit` | `survey` → `audit` → `synthesize` | Аудит без изменений в коде |
| `auto` | план от LLM-планировщика | Нестандартная задача |
| `stack` | `architect/discover` → SPEC approval → planner → plan review → card implement → gate → verify → close | Role-based процесс с явным подтверждением SPEC и PLAN |

`plan`, `investigate`, `survey`, `review`, `verify`, `audit`, `synthesize` работают
с запретом на `edit`, `shell` и `subagent`. Реализация (`implement`, `fix`) получает
полный доступ, но её действия ограничены permission-политикой и worktree.

## Stack pipeline: discover, SPEC approval, plan review, cards и close

```bash
npm run v2 -- --cwd /path/to/project --pipeline stack "Нужно переработать загрузчик конфигов"
```

После discover команда завершается с кодом `2` в `awaiting_spec` и печатает готовую
команду продолжения. После правки `SPEC.md`:

```bash
npm run v2 -- --cwd /path/to/project --pipeline stack \
  --resume run-20261129T120000000Z --approve-spec
```

`--approve-spec` добавляется только для `awaiting_spec`; resume уже утверждённого
checkpoint выполняется без него. Если исходный run запускался с явным `--model`,
команда resume сохраняет его и не подменяет role-profile моделями.
`--pipeline stack` нельзя комбинировать с
`--plan-only`, `--from-plan`, `--direct` или `--agent`: stack сам выбирает пять
ролей и не должен молча игнорировать эти флаги.

В карточках C3–C5 реализован полный stack lifecycle:

1. Runner резолвит пять ролей из живого списка агентов OpenCode.
2. `architect` работает read-only и возвращает один JSON-объект с `spec_markdown`
   и `questions`.
3. Runner сам атомарно пишет `SPEC.md` в worktree и checkpoint
   `.deus/runs/<runId>/run.json`; фаза становится `awaiting_spec`, статус — `waiting`.
4. Код выхода — `2`. В консоль печатается готовая команда resume с `--approve-spec`.
5. Пользователь может поправить `SPEC.md` в worktree. `--approve-spec --resume`
   переписывает строку `Status:` в шапке на `confirmed` (если строки нет — добавляет
   её), затем считает SHA-256 уже утверждённых байтов и сохраняет approval timestamp/hash;
   сразу продолжается `planning`. Открытые вопросы архитектора печатаются, пишутся в
   `questions.md` и передаются planner как принятые допущения. Изменённый после approval
   SPEC блокирует следующий resume.
6. `planner` возвращает `StackPlan` из 1–8 карточек. Восемь — потолок, а не цель:
   planner просят резать по смыслу, чтобы карточка помещалась в одну сессию
   implementer'а (`mechanical` — один связный дифф, обычно 1–3 файла). План из
   9+ карточек — plan-дефект: один rework с просьбой объединить карточки, второй
   такой план останавливает run как `blocked`. Этот rework не тратит бюджет
   reviewer'а (`planLimitRework` отдельно от `planRework`). Runner атомарно пишет
   `PLAN.md` и `plan.json`, сохраняет plan hash и передаёт план `reviewer`. Prompt
   явно исключает runner-owned `SPEC.md`, `PLAN.md`, `plan.json` из diff карточек
   и критериев чистоты git.
7. `pass` переводит checkpoint в `implementing`. `changes_requested` возвращает
   findings planner один раз; второй `changes_requested` или `blocked` останавливает
   run. Невалидный plan/verdict — `failed`, а не implicit pass (исключение — план
   сверх потолка карточек: это один rework, а не падение).
8. После `pass` runner выполняет карточки линейно. Каждая получает отдельный
   `implement-<card-id>` шаг с утверждёнными SPEC/PLAN и контекстом карточки.
   `kind: mechanical` исполняет `implementer-local`, остальные — платный
   `implementer`. Если mechanical-карточке не хватает агента или его модели,
   run падает `failed` до reviewer и до сессии.
9. Перед каждой paid-попыткой сохраняется fingerprint worktree. Runner-owned
   `SPEC.md`, `PLAN.md`, `plan.json` и `.deus/**` не считаются изменением карточки;
   пустой diff в git-worktree даёт `step produced no changes`. После plan-rework
   это требование для пересмотренной карточки снимается: дефект был в карточке,
   а gate и verifier остаются. После эскалации локала `requireChanges` тоже
   снимается: локал мог оставить частичный diff.
10. После implement запускается существующий gate с baseline. Gate retry имеет
    отдельный лимит попыток и не расходует verifier rework. Verifier получает
    SPEC, PLAN, diff с содержимым новых файлов, gate evidence и строгий verdict
    contract с полем `defect`.
11. `defect` разветвляет verifier-вердикт:
    - `code` — `changes_requested` возвращает карточку implementer один раз;
    - `plan` — фаза `replanning`: planner пересматривает ровно одну карточку,
      targeted reviewer проверяет только её, затем implementer получает новую
      карточку. Это отдельный `cardPlanRework` 0→1, `cardRework` не тратится;
    - `spec`/`environment` — run останавливается `blocked` без planner и кода;
    - `blocked` останавливает run; повторный plan-дефект по карточке — `blocked`.
12. Implementer может вернуть машинный `BLOCKED` с `defect: impossible|plan|spec`;
    локал использует `needs-exploration`. Любой блокер локала — эскалация: та же
    карточка один раз уходит платному `implementer`, без траты `cardRework` и
    `cardPlanRework`, с сохранённым `escalationFeedback`. `needs-exploration` от
    платного трактуется как `plan`; `impossible`/`plan` уходят в `replanning`,
    `spec` — в `blocked`; частичный diff не считается выполнением карточки.
    Эскалация сбрасывает `gateAttempt` и не даёт ложный `produced no changes`.
13. `PLAN.md`/`plan.json` пишет только runner и только после targeted review pass:
    до этого старый принятый план и его hash остаются валидными для resume.
    Planner обязан сохранить goal, порядок, id и все нетронутые карточки; иначе
    run закрывается `blocked`, а не принимает переписанный план.
14. После последней карточки implementer выполняет close: документация и
    инварианты без обязательного diff. Runner сам пишет `close-report.md`, ещё раз
    проверяет hashes и gate, и только затем возвращает `succeeded` в CLI.
15. Apply вызывается существующим CLI только после `succeeded` и повторной проверки
    SPEC/PLAN hashes. `waiting`, `blocked`, `failed` и `interrupted` не коммитят,
    не мержат и не принимают изменения.

Обычный `--resume` без `--approve-spec` не повторяет завершённые discover, planner,
reviewer, карточки и close. Незавершённая paid-попытка повторяется с сохранёнными
`attempt`, `priorCost` и `costKnown`; gate feedback и verifier findings остаются в
checkpoint. SPEC/PLAN hashes проверяются перед review, implement, verify, close и
apply.

StackPlan — отдельная схема карточек `id/title/why/what/how/dependsOn/degradation/checks/rollback`
плюс optional `kind: mechanical|exploratory`. Она не использует legacy `PlanStep`;
runner выбирает исполнителя по `kind`, но `PLAN.md` с карточками остаётся
runner-owned. Старые `build/fix/audit/auto` не меняют поведение.

## Fan-out режим A

Opt-in режим: `plan_review` и `verify` могут выполниться N read-only сессиями
одной волной, а их вердикты сводит код. Настраивается только через `deus.json`;
CLI-флагов у fan-out нет. `n=1` (или отсутствие блока) выключает режим для фазы
и оставляет прежнее поведение.

### Config

```json
{
  "fanout": {
    "review": { "n": 3, "partition": "area", "seed": 0 },
    "verify": {
      "n": 3,
      "partition": "angle",
      "angles": ["spec", "regressions", "state", "security"],
      "seed": 1
    }
  }
}
```

- `n` — целое `1..5`, по умолчанию `1`. `review` и `verify` независимы.
- `review.partition` — `"area"` (по умолчанию, пул — id карточек принятого
  плана) или `"angle"`. `verify.partition` — только `"angle"`.
- `seed` — `null` или целое `≥0` (по умолчанию `0`). Это **сдвиг раскладки, а
  не seed модели**: в `ExecutorInput` он не передаётся.
- `angles` — 1–8 уникальных непустых строк без переводов строки. У `verify`
  по умолчанию четыре угла: `spec`, `regressions`, `state`, `security`.
  `review.angles` обязателен при `partition="angle"` и `n>1`; при `n=1` не
  требуется.
- `n <= размер пула` проверяется до первой fan-out-сессии. Для `angle` — уже
  в `loadConfig`; для `area` — после planning, когда известны карточки. Тихого
  уменьшения `n` нет.
- Неизвестные ключи внутри `fanout`/`review`/`verify` — ошибка. `fanout.plan`
  и `fanout.implement` не принимаются: режимы B/C1 не входят в этот срез.
- Смена `n`/`partition`/`seed`/`angles` при активном манифесте на resume —
  `invalid_input` до сессии; манифест авторитетен.

### Раскладка

Пул циклически сдвигается на `seed mod len(pool)` и делится на `n` непрерывных
кусков: `start_i = floor(i * len / n)`, `end_i = floor((i + 1) * len / n)`.
Каждый элемент пула попадает ровно в один узел, размеры кусков отличаются не
более чем на единицу. Одинаковые `(pool, n, seed)` дают одинаковую раскладку;
`seed` меняет только то, какой узел получает какой кусок. Раскладка пишется в
checkpoint до первой сессии и на resume не пересчитывается.

### Исполнение

1. Runner резолвит N шагов той же роли (`reviewer`/`verifier`) и тех же прав
   (`stackPermissions`); новых агентов и permissions нет. Все сессии read-only.
2. При `--max-cost` до первой сессии выполняется preflight **всех N моделей**
   через `modelFor` и `preflightCostCap`; неизвестная цена — отказ до любой
   сессии.
3. До волны проверяются бюджеты: `budget.maxSteps`
   (`usage.sessions + runnable.length <= maxSteps`, где `runnable` — только
   незавершённые узлы: pending/in-flight/failed/interrupted; на resume успешные
   узлы не считаются), per-agent `agentBudgetError` (остаток `maxCost` должен
   быть `> 0`, неизвестный расход — fail-closed) и run cap
   (`isRunCostKnown(state)` и `totalCost(state) < maxCost`).
4. В `run.json` пишутся манифест фазы и pending-слоты всех узлов, затем N сессий
   запускаются одной волной в одном worktree. Перед каждым `executor.run` слот
   переводится в in-flight.
5. Каждый результат коммитится в checkpoint через один последовательный
   commit-queue внутри `runStack`: замена слота, `writeStepArtifact`,
   `persistRunState`. Узлы не пишут `run.json` и не пишут файлы проекта.
6. Cap мягкий: проверка идёт до волны, поэтому волна может перерасходовать
   лимит не более чем на N сессий. Это расширение правила «одна сессия может
   перерасходовать» на волну.

### Стоимость и checkpoint

- Pending-слот до запуска — известный ноль (`cost=0`, `costKnown=true`).
  In-flight слот (сессия началась, ответа нет) — unknown (`costKnown=false`).
- Provisional sticky `state.costKnown` снимается пересчётом только когда
  `state.steps.every(isStepCostKnown)`: известная волна не оставляет ложный
  unknown. Настоящий unknown (`priorCostKnown=false` или unknown-результат)
  пересчёт не проходит.
- Crash в окне сессии оставляет на диске unknown. Под `--max-cost` resume
  отказывает до сессии (`checkpoint cost is unknown`); без cap узел
  повторяется с `priorCostKnown=false`, поэтому поздний известный результат не
  стирает unknown прошлой попытки (R3a).
- `generation` входит в step id: `plan-review-g<gen>-node-<i>`,
  `verify-<card>-g<gen>-node-<i>`. Новый вход после rework создаёт новое
  поколение и новые слоты; старые остаются evidence.
- Manifest-поля и инварианты resume: активный манифест, совпадающий `phase`,
  сохранённые назначения, `hashBefore`/`fingerprintBefore`; чужой
  `generation`/конфиг — `invalid_input`, узел без манифеста или лишний/пропавший
  node-слот — `invalid_checkpoint`.
- `blocked`/`failed`/`interrupted` сохраняют манифест; resume повторяет только
  failed/interrupted узлы. Узел с валидным `blocked` — `succeeded` и повторно не
  запускается.

### Fan-in

Aggregate — **чистая функция в коде**, без LLM и без дополнительной сессии.
Она принимает только валидированные `Verdict` успешных узлов и статусы слотов:

| Исход узлов | Aggregate | Defect |
|---|---|---|
| все `pass` | `pass` | `none` |
| любой `blocked` | `blocked` | сильнейший defect |
| любой `changes_requested`, нет `blocked` | `changes_requested` | сильнейший defect |
| любой `failed`/`interrupted` узел | фаза `failed` | aggregate не выдаётся |
| неполное покрытие | `blocked` | `environment` |

Precedence: `spec > environment > plan > code`. Для `blocked` defect `plan`
нормализуется в `code` (strict-контракт запрещает `blocked+plan`) с
детерминированной строкой evidence; run всё равно остаётся `blocked`.
Findings дедуплицируются по `(file, line ?? 0, problem)`, severity — максимум;
evidence идёт в порядке узлов, synthetic evidence покрытия — в конце.
Aggregate сериализуется каноническим компактным JSON, его SHA-256 —
`aggregateHash`, и он обязан проходить `parseVerdict`.

Детерминизм относится к заданным вердиктам: одинаковый вход в разном порядке
завершения даёт одинаковые JSON и hash. Воспроизводимость самих моделей не
обещается.

### Routing, blocked и resume

- `plan_review`: `pass` → `implementing`; `changes_requested` → один plan
  rework, повторный — `blocked`; `blocked` → run `blocked`.
- `verify`: `pass` → следующая карточка или `closing`; `changes_requested+code`
  → один card rework; `changes_requested+plan` → `replanning`; `spec`/
  `environment` → `blocked`; `blocked` → `blocked`.
- C12 не ослабляется: любой `blocked`, включая `blocked(environment)`,
  останавливает run; `failed` не пропускает к apply. `blocked` — терминальный
  human checkpoint; `blocked-by-routing` (исчерпан rework, `spec`/`environment`)
  тоже терминален: манифест остаётся `aggregated`, resume возвращает тот же
  `blocked` без сессий.
- Aggregate получает legacy-id (`plan-review` или `verify-<card>`) и
  `attempt = generation`. Поэтому `acceptedCardsEvidence` и `close-report.md`
  видят aggregate без отдельных lookup'ов.

### Артефакты и наблюдаемость

- `fanout-<phase>[-<card>].json` и `.md`: назначения и `focus`, per-node
  verdict/defect/cost/model/sessionID, aggregate и `aggregateHash`, coverage,
  `hashBefore`/`hashAfter`, `fingerprintBefore`/`After`, `n`/`partition`/`seed`/
  `generation`.
- Step artifacts узлов — существующий `step-NN-<stepId>.md` (+ `-attempt-N.md`);
  legacy-имена (`plan-review.md`, `card-NN-*-verification.md`) сохраняются.
- `run.md`: блок `## Fan-out` с таблицей `index | focus | verdict | defect |
  cost | model` и строкой aggregate. Источник — активный манифест и все сводки
  `state.stack.lastFanout` (замена по `(phase, card)`) с dedupe по
  `(phase, card)` и приоритетом активного манифеста. На blocked-прогоне
  активный манифест хранит `index`/`focus`/`state`, поэтому узловые
  `verdict`/`defect`/`cost`/`model` в fan-out таблице могут быть `—`; реальные
  вердикты узлов остаются в штатной таблице Steps. Строка aggregate при
  `aggregated` содержит вердикт.
- Progress: `[stack] plan review node i/N — …` и
  `[stack] verify <card> node i/N — …`; агрегат — отдельная строка.
- Exit codes не меняются: `blocked` — `2`, `failed`/`interrupted` — `1`,
  успех — `0` (если нет pending merge).
- Исключение P7: добавление fan-out блока в `writeRunSummary` меняет только
  рендер `run.md`, но не pipeline/DAG-исполнение.

### `n=1` и ограничения

`n=1` — строгая совместимость: один шаг, старые step id (`plan-review`,
`verify-<card>`), старые артефакты, старый resume и старая стоимость. Никаких
манифестов, pending-слотов, synthetic aggregate и дополнительных сессий.

Ограничения mixed-mode:

- P10: включить fan-out (`n>1`) на legacy-checkpoint, где уже есть одиночный
  слот `plan-review`/`verify-<card>` без сводки, нельзя — `invalid_input` до
  сессии. Проверка выполняется только при эффективном `n>1`.
- P11: вернуться с `n>1` на `n=1` на уже завершённой fan-out-фазе нельзя —
  `invalid_input` до сессии, иначе n=1-ветка переиспользовала бы aggregate как
  одиночный вердикт.

Не поддерживаются: режим B (best-of-N), adapter C1 «план → доска», шарды C2,
aggregate post-merge gate, `card-stack` mini-stack и V1. Live/paid прогоны в
приёмке не используются; доказательство — unit/integration с fake executor.

## Планировщик

```bash
npm run v2 -- --cwd /path/to/project --pipeline auto "Перепиши загрузчик конфигов на новый формат"
```

Планировщик — отдельный шаг с агентом `plan`. Он возвращает JSON:

```json
{
  "goal": "переписать загрузчик",
  "steps": [
    { "id": "investigate", "agent": "plan", "mode": "analyze", "task": "найди текущий загрузчик" },
    { "id": "rewrite", "agent": "build", "mode": "change", "task": "перепиши загрузчик" },
    { "id": "review", "agent": "build", "mode": "analyze", "task": "проверь diff" }
  ]
}
```

Ограничения плана:

- 1–8 шагов, уникальные `id`;
- агент только из списка существующих агентов OpenCode;
- `analyze` — только чтение, `change` — правки и команды;
- если есть `change`, последний шаг обязан быть `analyze`;
- свои permission-правила и новых агентов план создать не может.

Посмотреть план без запуска:

```bash
npm run v2 -- --cwd /path/to/project --plan-only "та же задача"
```

План сохраняется в `.deus/runs/<runId>/plan.json` и печатается в stdout. Его можно
поправить руками и запустить (задачу можно не повторять — возьмётся `goal` из плана):

```bash
npm run v2 -- --cwd /path/to/project --from-plan plan.json
```

Невалидный ответ планировщика повторяется дважды с текстом ошибки. После этого
прогон падает, а не подменяется фиксированным пайплайном.

## Проверка результата (gate)

Шаги реализации (`implement`, `fix` и все `change`-шаги плана) помечены `gate`.
Если такой шаг не изменил ни одного файла, он падает с `step produced no changes`:
для change-задачи пустой diff — это не успех.
После шага раннер сам запускает команды проверки из `deus.json` (или
`npm test`, если конфига нет):

- exit code 0 — шаг принят;
- ошибка — раннер запускает шаг ещё раз, приложив вывод упавшей команды;
- по умолчанию две попытки всего, затем прогон падает.

Перед первым gated-шагом раннер один раз запускает проверки на нетронутом worktree —
это baseline. Дальше результаты сравниваются:

- baseline зелёный — любая ошибка блокирует шаг;
- baseline красный, падают те же тесты — шаг проходит с предупреждением;
- появились новые падающие тесты — шаг падает и уходит в retry.

Сравнение идёт по именам упавших тестов в выводе (node:test, jest, mocha, vitest,
pytest, go test). Компиляторные и тулзовые ошибки (`error TS…`, `error[E…]`,
`error:`, `make: *** … Error N`, `ENOENT`, `sh: N:`, `panic:`, `Segmentation fault`,
`Killed`) сравниваются построчно и не прячутся за уже известным падением.
Runtime-ошибки (`AssertionError`, `TypeError`, …) сравниваются по классу: изменившийся
текст ассерта — не новое падение, новый класс ошибки — падение. Любой timeout
считается провалом: прогон, который не успел провериться, не мержится.
Если baseline был красным, запускаются все проверки, а не только первая. Если
текущий вывод не распознан: идентичный вывод считается pre-existing, изменившийся —
падением (сравнить нельзя, поэтому fail-closed). Отключить сравнение:
`--no-baseline` или `"baseline": false`.

Вывод проверок сохраняется в артефакт шага, baseline — в `run.json`.
Отключить проверки совсем: `--no-gate`.

Для `stack` gate выполняется после каждой карточки и после close, до verifier или
`succeeded`. Diff/verification artifacts находятся в `.deus/runs/<runId>/`:
`card-NN-<id>-diff.md`, `card-NN-<id>-verification.md` и `close-report.md`.
В diff evidence входят не только tracked-изменения, но и содержимое untracked-файлов
с ограничением размера; runner-owned SPEC/PLAN и runtime-каталог исключены.

`run.md` — человекочитаемая сводка прогона. Для stack она содержит фазу, SPEC/PLAN
hashes, принятие плана, текущую карточку, rework-счётчики, close timestamp и последний
structured verdict; таблица шагов показывает verdict каждого reviewer/verifier шага.
Старые `run.md` без stack-полей остаются читаемыми, а отсутствующий verdict
отображается как `—`.

Чего gate не делает:

- не мешает агенту удалить тест полностью — в промпте есть запрет, а review-шаг
  видит diff, но машинной гарантии нет;
- не устанавливает зависимости. В worktree `node_modules` симлинкуется из проекта,
  если git его игнорирует; иначе проверки могут не запуститься;
- не гарантирует распознавание новых падений в нестандартном формате вывода.

## Результат в основном дереве

После успешного прогона worktree коммитится в ветку `deus/<runId>`.

Авто-мерж выполняется, если:

- прогон завершился успешно;
- основное дерево чистое;
- проект не в detached HEAD.

`HEAD` может сдвинуться за время прогона. Если слияние проходит без конфликтов —
оно выполняется сразу. Если есть конфликты, раннер запускает агента `build` в
основном дереве: агент правит только конфликтные файлы, без shell и без коммита.
Технически edit разрешён только на файлы из списка конфликтов; `.git`, `.deus`,
`node_modules`, секреты, webfetch и внешние пути запрещены.
После агента раннер проверяет, что не осталось маркеров и правок вне списка,
прогоняет checks и делает merge-коммит. Если checks создали файлы вне конфликтов,
авто-мерж отклоняется. Любой сбой — `git merge --abort`, изменения остаются в ветке.

Перед мержем проверяется, что проект на той же ветке, что и при старте, история
содержит базовый коммит, дерево чистое, а ветка не трогает untracked-файлы под
ignore-правилами. Иначе раннер не трогает основное дерево и оставляет ветку.
Пустая ветка (коммит не состоялся) не считается влитой: раннер до-коммитит
изменения, а если worktree чист — возвращает `skipped`.

Мерж идёт через `--no-ff`, поэтому весь прогон откатывается одним `git revert -m 1`.
Если авто-мерж выключен или условия не выполнены, раннер оставляет ветку и
печатает команду мержа. Отключить авто-мерж: `--no-merge`.

`applyRun` сам отказывается коммитить и мержить checkpoint со статусом не
`succeeded`, даже если его вызовут в обход CLI. Для stack CLI дополнительно
перепроверяет SPEC/PLAN hashes непосредственно перед apply; ожидание, блокировка,
ошибка и прерывание не создают commit/merge.

Код выхода: `0` — успех и мерж выполнен (или изменений нет), `1` — прогон упал,
`2` — прогон успешен, но изменения остались в ветке и требуют ручного мержа.
Для `stack` те же коды означают: `0` — `succeeded` без незавершённого apply,
`2` — SPEC approval, block или успешный run с веткой, ожидающей ручного мержа,
`1` — failed/interrupted. Точная команда resume печатается для любого завершённого
checkpoint; для `awaiting_spec` она содержит `--approve-spec`.

```bash
npm run v2 -- ...              # авто-мерж при чистых условиях
npm run v2 -- --no-merge ...   # только ветка
```

## Один агент

```bash
npm run v2 -- --cwd /path/to/project --direct --agent build "Почини тест в math.test.js"
```

`--direct` не запускает пайплайн: один шаг, один агент. Результат проверяется
gate, как обычный шаг; отключить: `--no-gate`.

## Таймауты и зависший провайдер

`--timeout` (секунды, по умолчанию 900) — предел на шаг. Дополнительно работает
watchdog на «нет первого вывода»: если за 5 минут (`firstOutputMs`) сессия не отдала
ни одного токена, раннер прерывает её и падает с сообщением
`no model output after 300s: the provider did not start responding` вместо
молчаливого ожидания всего таймаута. Так выглядит зависший провайдер: сессия
«busy» без токенов, а `npm run v2:smoke` тоже отвечает таймаутом.

Watchdog закрывает именно отсутствие первого ответа. Если зависание случилось
посередине шага (токены уже пошли), сработает общий `--timeout`.

Каждый runner-owned вызов OpenCode дополнительно ограничен абсолютным deadline:
HTTP — 30 s на вызов, cleanup — 5 s общим бюджетом, service discovery/ensure —
120 s. Per-call timeout не выходит за остаток операции. `followUp` начинает deadline
до snapshot и включает prompt, polling и finish. Cleanup использует свежий signal,
поэтому отмена прогона всё ещё может прервать сессию, но не может удлинить шаг
бесконечно. Молчащий HTTP/TCP сервер проверяется реальным subprocess smoke: процесс
выходит, socket закрывается, project lock снимается.

## Resume

Если процесс убит или получил `Ctrl+C`, раннер прерывает активную сессию и пишет
чекпоинт. Продолжить:

```bash
npm run v2 -- --cwd /path/to/project --resume run-20261121T114203
```

Успешные шаги не повторяются. Повторяется только шаг, который был прерван или упал.
Если шаг упал на проверках, при возобновлении в промпт попадает вывод проверок.
Worktree и план берутся из чекпоинта. Модель прогона — фолбэк: `model` из шапки агента
применяется и на возобновлении, явный `--model` перекрывает всё. Для stack явно
выбранный `--model` сохраняется в checkpoint и продолжает перекрывать profile на
последующих resume.

Для stack в фазе `awaiting_spec` используйте напечатанную команду с
`--approve-spec --resume`. Approval выполняется под тем же project lock, что и прогон;
hash берётся от текущего `SPEC.md`, а не от старого черновика. В фазах `planning` и
`plan_review` продолжайте обычным `--resume <runId>` без `--approve-spec`.

Старые checkpoints без `costKnown` читаются, но legacy zero и legacy retries без
`priorCostKnown=true` считаются неизвестной стоимостью. Без cap resume работает и
показывает `cost=unknown`; с `--max-cost` такой checkpoint отклоняется до новой
сессии. Явно продолжить без лимита можно через `--no-max-cost`.

## Worktree

По умолчанию прогон идёт в отдельном git worktree:

```
<project>/.deus/worktrees/<runId>
```

Это защищает основное дерево от изменений агента. Незакоммиченные изменения в
основное дерево **не попадают** — worktree создаётся от `HEAD`. Если нужен прямой
прогон:

```bash
npm run v2 -- --no-worktree ...
```

`node_modules` из проекта симлинкуется в worktree, если он есть и git его игнорирует:
без этого проверки не найдут зависимости. `--cwd` должен указывать на корень
git-репозитория; подкаталог (monorepo package) отклоняется с понятной ошибкой.

После прогона worktree остаётся для ревью. Изменения уже закоммичены в ветку,
поэтому смотреть их нужно из основного дерева:

```bash
git -C <project> diff <baseCommit>..deus/<runId>
```

`<baseCommit>` есть в `run.json`.

Удалить worktree после успеха: `--cleanup`. Удаление пропускается, если изменения
не удалось закоммитить.

## Permission-политика

По умолчанию раннер разрешает обычные команды и запрещает опасные:

- `git push` (в том числе `git -C … push`)
- `git reset --hard`
- `git clean -f`
- `rm -rf /` (в том числе `rm -rf -- /`)
- `sudo`
- `mkfs`, `dd if=`
- `shutdown`, `reboot`
- `curl | sh`, `wget | bash`
- чтение и правка `.env`, `*.env`, `.envrc`, приватных ключей (`*.pem`, `*.key`, `*.p12`, `*.pfx`) и `.ssh/.aws/.gnupg`
- `env`, `set`, `printenv` через shell
- `webfetch`, `websearch`, `external_directory`

Свой файл: `.deus/policy.json` в проекте, `policy` в `deus.json` или `--policy <file>`.

```json
{
  "default": "allow",
  "rules": [
    { "match": "git push", "decision": "deny", "reason": "push is a human decision" },
    { "match": "npm test", "decision": "allow", "reason": "tests are safe" }
  ]
}
```

Правила применяются по порядку, побеждает последнее совпадение. `match` — регулярное
выражение по строке `action resource`. `deny` отправляется агенту как `reject`,
`allow` — как `once`.

Раннер принудительно переводит `shell` в `ask` на уровне сессии и отвечает сам,
поэтому политика применяется и к агентам, у которых shell разрешён по умолчанию.
То же для чтения `.env`, ключей, `.ssh/.aws/.gnupg` и `webfetch`: они приходят как
`ask` и решаются политикой. `deny` из policy-файла имеет приоритет над разрешениями
агента. Плата за это — до ~250 мс на shell-команду, пока раннер отвечает на запрос.

Широкое правило вида `{"match":".*","decision":"allow"}` перекрывает встроенные
запреты: policy-файл доверенный, но это стоит помнить.

### Это не песочница

Политика — набор предохранителей, а не граница изоляции. Проверено чтением кода и
живыми пробами:

- Правила матчатся по строке `action resource`, то есть по сырому тексту команды, а
  не по разобранному argv. Обход через `xargs`, `base64 -d | sh` или «записать
  скрипт, потом запустить» не ловится.
- `defaultDecision` по умолчанию `allow`: действие, которого нет среди deny-правил
  (нестандартный MCP-тул, новый tool), будет разрешено.
- Набор действий задаёт сервер: правило `read <path>` сработает, только если агент
  шлёт именно `read`. Для абсолютного пути вне проекта сервер обычно шлёт
  `external_directory`, и тогда срабатывает deny-правило — но это поведение
  сервера, а не гарантия раннера.
- `shell` приходит как `ask` и решается по тексту команды, поэтому `bash -c '...'`,
  `node -e '...'` и подобные проходят ту же текстовую проверку, а не разбор
  аргументов.

Реальная изоляция (чужие креды, сеть, файловая система хоста) — задача sandbox'а или
контейнера вокруг процесса. Политика нужна, чтобы агент не сделал глупость по
ошибке, а не чтобы остановить того, кто сознательно ищет обход.

## Реестр агентов

Раннер читает шапку (frontmatter) `.opencode/agents/*.md` из рабочей директории прогона.
Кроме нативных полей OpenCode (`model`, `tools`, `permission`, `temperature`, `steps`)
понимает четыре своих:

| Поле | Значение | По умолчанию |
|---|---|---|
| `role` | метка роли для доски и планировщика | `worker` |
| `reports_to` | id агента, которому подчиняется (≤ 2 уровней, без циклов) | — |
| `workspace` | `read-only` или путь внутри проекта | без сужения |
| `budget` | `{ maxCost, maxSteps }` | — |

Все четыре необязательны. Битое поле, незакрытый блок или битый YAML — падение до первой
сессии, с именем файла.

**Что уже действует:**

- `model` из шапки — fallback после `--model`, `stepModels` и profile/built-in model;
  `role` участвует в выборе profile-модели. Работает и на `--resume`.
- `workspace` — cwd сессии. `workspace: services/api` стартует сессию в
  `<workDir>/services/api`; каталог должен существовать, а `realpath` — остаться
  внутри `workDir`, иначе шаг падает до `session.create`. Действует в stack,
  legacy pipelines и team (для задачи — внутри её worktree). Разрешение
  merge-конфликтов в apply — вне области: resolver обязан работать в `projectDir`.
- `workspace: read-only` у агента на write-шаге — ошибка конфигурации и падение до
  сессии. Read-only шаг (полный `edit * deny` без `allow/ask`) поле не меняет.
  В team каждая задача пишет код, поэтому read-only агент получает `blocked`
  без открытия сессии.
- `budget.maxCost` и `maxSteps` — лимиты агента за прогон, в stack и team.
  `maxCost` складывается по всем его попыткам, обрезается `--max-cost`, а при
  превышении stack падает `failed`, как общий потолок; team блокирует задачи
  этого агента, не останавливая остальных. Лимит мягкий: проверяется до сессии,
  поэтому одна сессия (а в team — параллельный пул) может его перерасходовать;
  первая сессия на модели с неизвестной ценой — probe. `maxSteps` считает
  открытые сессии, включая `close`. В team счётчик живёт в `team.json`
  (`agentUsage`) и переживает `--resume`; чекпоинт без него даёт предупреждение и
  начинает с нуля.
- Поля читаются только из `.opencode/agents` рабочей директории: pipeline — из
  `workDir` прогона, team — из `projectDir`. Для worktree файл агента должен быть
  закоммичен; глобальный агент без файла даёт предупреждение в лог, а не тихий
  игнор.

**Что пока только данные:** `reports_to` читается и валидируется (цель
существует, без циклов, глубина ≤ 2), но маршрут блокеров по нему не строится:
иерархия `orchestrator-conductor → sub-orchestrator → worker` появится в прогоне
вместе с суб-оркестраторами. `tools` — нативное поле: его соблюдает сам сервер
OpenCode по тому же файлу, раннер лишь проверяет форму.

Сервер OpenCode лишние ключи в шапке принимает (проверено живым прогоном), но `agent.list`
их не отдаёт, поэтому реестр читает файлы сам.

### Пять ролей stack

В `.opencode/agents/` добавлены `architect`, `planner`, `reviewer`, `implementer`,
`verifier`. Они переиспользуют модель `gemini-skills`, но адаптированы для deus:
runner сохраняет SPEC/PLAN, а reviewer/verifier получают read-only overlay.
Глобальные agent definitions тоже допустимы — локальные копии не обязательны.

`implementer-local` — опциональный исполнитель mechanical-карточек, не шестая роль.
Его модель берётся из live-списка агентов и попадает в `step.model`; без модели и
без `--model` mechanical-план падает до сессии. Для worktree-прогона файл агента
должен быть закоммичен: worktree создаётся из HEAD, и незакоммиченный агент в него
не попадёт. Stack runner использует эти роли; старые `build/fix/audit` остаются на
своих агентах, пока шаг не перепривязан через `deus.json.pipelineAgents`.

## Доска задач

Долгоживущая команда ведёт задачи в `<project>/.deus/board.db` (SQLite, WAL).
`--board` открывает базу **только на чтение**: ничего не создаёт и не меняет.

Статусы: `backlog → claimed → running → review → done`, плюс `blocked`, `cancelled`
и `awaiting_spec` — человеческая пауза: карточка ждёт спецификацию, а не исполнителя,
и `--team-run` её не берёт.
У задачи есть `flow`: `session` (по умолчанию, прежний путь team) или
`stack`/`stack_strict` (mini-stack, phase 2b–2c). `flow=session` не получает
`stack_run` и `card.json`.
`running → done` запрещён: результат обязан пройти `review`, а в `done` задачу переводит
только пройденный gate (`verification.status = passed`). Доска сама проверки не запускает:
вызывающий передаёт результат `gate.ts` в `submit`, и только он отвечает за его правдивость.

Переходы phase 1:

| Из | Действие | В |
|---|---|---|
| `backlog` | `await-spec` | `awaiting_spec` |
| `awaiting_spec` | `spec-ready` | `backlog` |
| `awaiting_spec` | `cancel` | `cancelled` |

`await-spec` из любого другого статуса, как и `spec-ready` не из `awaiting_spec`, —
`invalid_transition` (exit 1). Исключение — stack-карточка в `backlog`: `spec-ready` для неё
штатный идемпотентный no-op (ничего не пишет), закрывающий окно падения после approval.
Обе команды бесплатные: не зовут модель, не создают
сессию, не меняют `attempt` — повторная команда не даёт тихого no-op, а ту же ошибку.

`awaiting_spec` на доске — не фаза пайплайна: в stack (`run.json`) фаза
`awaiting_spec` снимается `--approve-spec --resume`, а на доске статус снимает
`--board-task spec-ready` (и возвращает задачу в `backlog`).

Схема: `board.db` — SQLite v7. v6 добавил в `CHECK(board_tasks.status)` только
`awaiting_spec`. v7 — отдельный rebuild `board_tasks`: колонки
`flow TEXT NOT NULL DEFAULT 'session' CHECK(flow IN ('session','stack','stack_strict'))`
и `stack_run TEXT NULL` (run id `run-…`, не JSON; не уникален — несколько карточек
могут ссылаться на один run), плюс partial index по `stack_run`. Все существующие
строки получают `flow='session'`, `stack_run=NULL`. Новых `spec_hash`/`phase` на
доске нет: фаза и hash живут в `card.json`.

Миграция идемпотентна через `user_version`, forward-only; v4/v5 идут через v6, а
v6 read-only (`--board`, `--board-graph`) работает без миграции. Повторное открытие
v7 ничего не перестраивает; version > 7 — ошибка, не тихое понижение. Rebuild
таблицы не read-only: перед первой миграцией рабочей БД сделайте backup —
`cp board.db board.db.bak`.

Задачу забирает один: аренда идёт через CAS, `claimed` живёт по лизингу от 1 до 600 с
(по умолчанию 120), просроченную аренду можно перехватить. У `running` лизинга нет: если
исполнитель умер и токен потерян, задачу возвращает ведущий команды (`block`, затем
`retry`) — без токена это разрешено только ему. Зависимости (`depends_on`) не дают взять
задачу раньше предков. Каждый переход пишет событие в той же транзакции, а write-транзакции
берут блокировку сразу (`BEGIN IMMEDIATE`), иначе несколько процессов ловят
`SQLITE_BUSY_SNAPSHOT`.

Уборка не автоматическая: `prune()` (по умолчанию `done`/`cancelled` — 30 дней, события —
90) вызывается явно. Задачи, от которых зависят живые, не удаляются; события живых задач
сохраняются, чистится только висячее.

Имя команды уникально среди **активных**. После `closeTeam` имя освобождается, и при
следующем открытии создаётся новый активный `main`.

### Доска из CLI

Читать — `--board`. Менять — `--board-task <действие>` с `--board-id`; актор по умолчанию
`main` (`--board-actor`), а `assignee` и модель при создании задаются отдельно
(`--board-assignee`, `--board-model`). `--board` печатает `@assignee` и `model=…`, когда
они заданы. Вывод машинно-читаемый: `add` печатает `task: <id>`, остальные действия — `task: <id> status: <…>`,
`claim` — `claim_token:` и `lease_until:`. Проигранная гонка за задачу — не ошибка:
строка начинается с `claim: none`, exit 0.

```bash
deus --team-add --team-name research --team-goal "…"
deus --board-task add --board-title "…" --board-goal "…" [--board-team main] \
  [--board-assignee fixer] [--board-model provider/model#variant] \
  [--board-flow session]
deus --board-task set-flow --board-id bt-… --board-flow session
deus --board-task claim --board-id bt-…
deus --board-task start --board-id bt-… --board-token … --board-execution-ref run-…/step
deus --board-task submit --board-id bt-… --board-token … --board-gate passed --board-summary "…"
deus --board-task accept --board-id bt-…
deus --board-task rework --board-id bt-… --board-note "что поправить"
deus --board-task retry --board-id bt-…
deus --board-task block --board-id bt-… --board-reason "…" [--board-token …]
deus --board-task cancel --board-id bt-… [--board-token …]
deus --board-task await-spec --board-id bt-… [--board-reason "…"]
deus --board-task spec-ready --board-id bt-…
deus --board-task reset-stack --board-id bt-…
```

`--board-flow` допустим только с `add`/`set-flow` и принимает `session|stack|stack_strict`;
live-CLI включает все три flow. `set-flow` меняет
flow только у `backlog`-задачи с `stack_run=NULL`; `card.json` проверяется лишь для
текущего `stack_run`, поэтому после `reset-stack` старый evidence-card не мешает, а без
текущей карточки команда проходит; иначе — `invalid_transition`. `add` без флага создаёт `flow=session`.

`submit` требует явный `--board-gate`: доска не угадывает, прошли проверки или нет.
Ошибка печатается как `error: <код>: <текст>` и даёт exit 1. Код есть у переходов доски
(`invalid_transition`, `not_owner`, `verification_required`, `not_found`…) и у ошибок
аргументов (`invalid_input`), так что агент-ведущий разбирает код, а не строку.

`await-spec`/`spec-ready` — переходы без токена: доска сначала проверяется
read-only, поэтому без доски или задачи — `not_found` (exit 1), а `.deus` и команда
`main` не создаются; вывод — `task: <id> status: <…>`. Для обычной карточки
`spec-ready` остаётся phase-1 status-only переходом `awaiting_spec → backlog`
(без файлов, hash, модели и расхода). Для stack-карточки (`stack_run` задан) он
дополнительно проверяет `card.json`, подтверждает `Status:` в SPEC, считает
SHA-256, пишет approval и `phase=planning`; модели, сессии и расхода по-прежнему
нет. `reset-stack` разрешён из `backlog`/`blocked`, очищает `stack_run` (blocked
заодно возвращает в `backlog`) и печатает путь старого каталога как evidence.

`--board-message <text>` кладёт заметку человека на задачу (`task/human-message`):
нужны `--board-id`, актор — `--board-actor` (по умолчанию `main`); вывод —
`task <id>: note added`. Заметка не меняет статус задачи; раннер читает её только в
промпт rework (последние три, обрезанные в 500 символов).

`--board` печатает по командам: `team <name> (<teamId>) — <status>`, затем задачи;
`awaiting_spec`-задачи — отдельным блоком до остальных, с готовой командой:

```text
  awaiting spec:
    bt-… Название (attempt 1) @assignee flow=stack stack=awaiting_spec stack_run=run-…
      spec: .deus/runs/run-…/bt-…/SPEC.md
    approve: deus --board-task spec-ready --board-id bt-…
```

У stack-карточки в обычной строке добавляется `flow=stack|stack_strict`,
`stack=<phase>` и `stack_run=run-…`; `flow=session` печатается как раньше. Если
`stack_run` задан, а `card.json` нет, выводится `stack: missing` и warning в stderr,
exit 0; битый card — `stack: invalid`, тоже warning и exit 0. `approve:` печатается
один раз и сохраняется у `awaiting_spec`. Заметки печатаются после строки задачи
(`note [actor, дата]: текст`). Если в команде только `awaiting_spec`-задачи,
печатается только блок `awaiting spec`; `(no tasks)` — только когда задач нет вообще.

### Stack-карточки: `flow`, `card.json` и resume (phase 2c)

Stack-карточка — обычная задача доски с `flow=stack|stack_strict`; `--team-run`
делает claim, worktree и `start`, а дальше фазы mini-stack ведёт `card-stack`.
Phase 2c проходит путь `discover → planning → plan_review → implementing →
verifying → closing` и отдаёт закрытую карточку внешнему пути team:
`commitWorktree` → `mergeBranch` → post-merge gate → `submit` → `accept`.
Staging-останова больше нет; live-CLI `flow=stack|stack_strict` включён, а
стоимость сходится через pending/complete ledger, `appliedUsageKeys`,
per-agent budget и агрегатный cap (см. «Стоимость»).

Checkpoint лежит в `.deus/runs/<stackRun>/<taskId>/`:
`card.json`, `SPEC.md`, `PLAN.md`, `plan.json`, discover/plan/plan-review артефакты.
`card.json` содержит `version`, `taskId`, `stackRun`, `flow`, `phase`, `status`,
`attempt`, `worktree`, ссылки и hash SPEC/approval/PLAN, `questions`, счётчики
rework и append-only `usage`. `phase` — только незавершённые фазы (`discover`,
`awaiting_spec`, `planning`, `plan_review`, `implementing`, `verifying`, `closing`);
`status` — состояние исполнения (`running`, `waiting`, `blocked`, `failed`,
`interrupted`, `succeeded`, `cancelled`). `waiting` возможен только вместе с
`awaiting_spec`, `succeeded` — только в `closing`.

Правила checkpoint:

- Писатель ровно один — `card-checkpoint`. `Board` остаётся единственным писателем
  статусов доски и `card.json` не читает; team только переводит результат фазы в
  переход доски. `card.json` не попадает в worktree.
- Read-modify-write идёт под per-card межпроцессным lock `card.lock` рядом с
  `card.json`: живой owner ждётся, мёртвый перехватывается по pid, чужой или
  нечитаемый owner — отказ. Lock не реентрантный и держится только на короткую
  запись, не на сессию, gate или git.
- Запись атомарна (`card.json.tmp` → rename) и идёт через CAS: ожидаемый SHA-256
  точных прочитанных байтов. Несовпадение — конфликт, а не перезапись; битый
  `card.json` — `invalid_checkpoint`, не «пустой». Lock и CAS дополняют друг
  друга: hash сверяется уже под lock.
- `taskId`/`stackRun`/`version` валидируются до сессии; `card.flow` обязан совпадать
  с flow карточки, иначе run останавливается `blocked`.

Порядок старта до первой платной сессии: проверить flow; claim (CAS), worktree,
`start`; `stackRun = task.stackRun ?? runId`; при `stack_run=NULL` —
`attachStackRun` (только `running` и только stack-flow; другое непустое значение —
`invalid_transition`); затем прочитать или атомарно создать начальный `card.json`
(`phase=discover`, `status=running`, `attempt`, `worktree`) и только после этого
запускать `architect`. Cross-run resume использует `task.stackRun`, а не новый
`runId`: новый run получает новый worktree/branch/`team.json`, но тот же
`stack_run` и каталог карточки, без второго attach и второго `card.json`.

**Recovery** выполняется на каждом заблокированном прогоне до выбора задач:

- `running` с валидным card: `phase=awaiting_spec` без approval паркуется через
  `Board.awaitSpec` без сессии; любая другая незавершённая фаза, включая
  `implementing`/`verifying`/`closing`, закрывается `blocked` с подсказкой про
  `retry` — вслепую paid-сессия не повторяется.
- `card.json` нет, а каталог пуст/отсутствует — `recoverStack` возвращает задачу в
  `backlog`, сохраняя `stack_run` и `attempt`; следующий прогон создаёт checkpoint
  заново и начинает discover.
- `card.json` нет, но в каталоге есть артефакты, либо card битый/чужой — `blocked`
  (`invalid_checkpoint`). Валидный `blocked` card — человеческая точка `retry`, его
  recovery не трогает.
- `reset-stack` — одна команда для потерянного/битого checkpoint: только из
  `backlog`/`blocked`, очищает `stack_run`, `blocked` возвращает в `backlog`, старый
  каталог остаётся evidence; следующий запуск создаёт новый `stack_run`.
  `retry` и `cancel` `stack_run` сохраняют.

**Hash guard.** Перед входом в `planning` сверяется SHA-256 точных байтов `SPEC.md`,
перед `plan_review` — `SPEC.md` и `PLAN.md` — с `spec.hash`/`approval.hash`/`plan.hash`
из card.
Approval меняет только строку `Status:` и хэширует уже утверждённые байты; mismatch
даёт `blocked` с требованием восстановить файлы или сделать `reset-stack`, новая
сессия не стартует. В 2b те же проверки стоят перед каждой
implementer/verifier/closing-сессией и перед внешними `commitWorktree`/`mergeBranch`.

**Implementing, verifying, closing.** `plan_review` с `pass` одной записью ставит
`phase=implementing, status=running` и продолжает тем же dispatch. Внутренние
карточки принятого PLAN идут последовательно в одном worktree: implementer-сессия
→ runner gate → verifier. `changes_requested` даёт один card rework, plan-дефект —
один replan, local implementer — одну эскалацию в paid. После последней карточки
`phase=closing`: close-сессия без `requireChanges`, gate и `close-report.md`.
Внутренний `blocked`/`failed`/`interrupted` не запускает внешний merge; шаг
implementer без изменений — `failed` (кроме rework/escalation).

**Q5.** `assignee` и `model` карточки влияют только на implementer; явный override
всегда ведёт в paid, без override local/paid решает stack-роль. Неизвестный
агент/модель — ошибка до claim и сессии. Cost-preflight ролей и effective
implementer, а также per-agent budget mini-stack входят в 2c и проверяются до
claim/сессии.

**Resume.** Worktree, branch и base карточки durable: при живом worktree и том же
attempt resume идёт с `currentCard` (stack `retry` сохраняет attempt — D1); при
потерянном worktree или другом attempt implementing начинается с карточки 1, а
approval, PLAN и ledger сохраняются. Cross-run использует `task.stackRun`, а не
новый `runId`.

**Cancel.** Safe-boundary cancel разрешён stack-карточке в `claimed`, `running` и
`review`; для `running` — только владельцу claim или лиду, и runner проверяет
доску перед каждой новой сессией и перед commit/merge. Увидев `cancelled`, он
останавливается без сессии и merge; `card.status=cancelled`, `stack_run`
сохраняется для аудита, resume запрещён. В `review` внешний путь уже завершён —
tombstone пишется через lock/CAS, `close-report.md` остаётся байт-в-байт. В
`claimed` live-сессии нет, поэтому tombstone касается только существующего card.

**Внешний merge.** После `status=succeeded` (`phase=closing`) team читает branch и
base из card, ещё раз проверяет hash контракта и идёт тем же внешним путём, что
`flow=session`: commit, merge, post-merge gate, `submit`, `accept`. `done` ставится
только после `verification.status=passed` и успешного post-merge gate; сам stack
commit/merge/accept не вызывает. Worktree и branch живут до завершения внешнего
пути: `keepWorktrees`, merge-провал и rollback работают как у session-пути;
отсутствующий worktree или несовпадающие branch/base — `blocked` без merge. Если
внешний путь не видит изменений, карточка уходит в `blocked` («a human must retry
or reset»), а не в `review`.

**Изоляция.** Две stack-карточки в одном прогоне независимы: провал одной не
валит соседнюю; упавшая остаётся `blocked`, успешная получает `done`, прогон
возвращает exit 2, `team.json` отражает обе.

**Стоимость.** Ledger сессий — `card.json.usage` с состояниями `pending`/`complete`:
перед платной сессией резервируется уникальный `usageKey`
(`<stackRun>/<taskId>/<n>`) как `pending` (без `sessionId`), после неё тот же ключ
переходит в `complete` с `sessionId` и стоимостью. `pending → complete` —
единственный переход, повторный complete той же сессии идемпотентен, чужой —
`invalid_checkpoint`; неизвестное не выдаётся за `$0`.
`team.json.summary.appliedUsageKeys` — exactly-once набор уже схлопнутых
complete-ключей (отсутствие = `[]`, битый/дубликат = `invalid_checkpoint`),
поэтому прошлый ledger входит в cap ровно один раз. `--max-cost` — агрегатный
порог остановки: проверяется перед каждой платной сессией над
`workCost + leadCost` и per-agent `budget`; unknown-трата останавливает прогон;
перелёт одной сессии возможен, жёсткий потолок не обещается.

### Граф: `--board-graph`

Read-only представление того же графа, который исполняет `--team-run`:

```bash
deus --board-graph [--board-team <name>] [--board-status <csv>] [--json]
```

- Доска открывается read-only: ничего не создаёт, не мигрирует и не пишет события.
  Без доски — `board: not created yet` (exit 0); с `--json` — пустой граф
  `boardCreated: false`.
- `--board-team <name>` — фильтр по имени команды; неизвестная команда —
  `not_found`, exit 1. Без флага — все команды.
- `--board-status <csv>` — фильтр по статусам (все восемь, включая
  `awaiting_spec`). Фильтр — проекция уже построенного графа: ready, слои и циклы
  считаются по полной доске, затем убираются узлы без нужного статуса; скрытые
  зависимости помечаются `(hidden)`. Неизвестный статус — `invalid_input`, exit 1.
- `--json` — тот же граф машиночитаемым объектом: `version`, `boardCreated`,
  `teams[].nodes/edges/layers/ready/waiting/unresolved/cycles/missingDependencies`,
  диагностика — `diagnostics` (`cycle`, `missing_dependency`,
  `invalid_dependency_json`). Печатается только объект, сообщения идут в stderr;
  обязательных полей `flow`/`stack_run` граф не добавляет и в 2b — контракт
  phase 1 сохраняется. Граф read-only работает и на v6 без миграции.
- Текст: `team <name> (<teamId>) — <status>`, затем `ready (N)`, слои (`layer 0:`
  и т.д.), `waiting (N): ждёт зависимости`, `unresolved (N):`, блок mermaid
  (`flowchart TD`, узлы `n0`, `n1`, …). Графическое `waiting` — задачи, ждущие
  зависимости, а не `waiting` из итоговой строки команды.
- Ready — тот же предикат, что у `selectReadyTasks`: `backlog` со всеми выполненными
  зависимостями или `claimed` с истёкшим лизингом; порядок — `priority` desc,
  `createdAt` asc. Граф не дублирует предикат: общий `board-ready.ts` используют и
  раннер, и граф (см. C15).
- Exit: `0`, если граф чист; `1`, если есть диагностика (цикл, отсутствующая
  зависимость, битый `depends_on_json`) — сам граф при этом всё равно печатается.

## Команда: worktree, gate, merge

Кодинговая команда — это конвейер, а не чат: каждый агент пишет в своё дерево, а `done` на
доске означает «изменения влиты и проверены».

```bash
deus --team-add --team-name coding --team-goal "…"
deus --board-task add --board-title "…" --board-goal "…" --board-team coding
deus --team-run --team-name coding --team-parallel 3
```

Кого и чем запускать, решают поля задачи: `assignee` — id агента (иначе `--agent`,
по умолчанию `build`), `model` (`--board-model`) — модель этой задачи. Приоритет:
`--model` → `model` задачи → модель агента из live `agent.list` → модель прогона;
явный `--model` отключает оба override. До claim и первой сессии раннер сверяет
assignee с живым списком агентов (`unknown_agent`) и проверяет все эффективные модели
через `--max-cost`. Значение `assignee`, которое доска записала сама как держателя
claim (`--board-actor`), ролью не считается и ведёт к fallback `--agent`.

`--policy <file>` (или `policy` в `deus.json`, `.deus/policy.json`) применяется к
сессиям воркеров команды; советник авто-лида всегда работает под deny-all, а не под
политикой проекта.

Ход одной задачи:

1. `claim` — один писатель на задачу (CAS на доске);
2. worktree `.deus/worktrees/t-<taskId>-a<attempt>-<run>`, ветка `deus/t-<taskId>-a<attempt>-<run>` —
   в имени и попытка, и прогон, поэтому ни повтор после `rework`, ни перезапуск после сбоя не
   упираются в старое дерево;
3. агент работает в этом дереве (в `workspace` агента, если он задан), сессия шага
   пишется в `run.json` (по ней `rework` найдёт исполнителя);
4. проверки проекта (`checks` из `deus.json`) идут **до** коммита, с сравнением baseline;
5. ветка коммитится и вливается в проект по одной (merge сериализован);
6. проект проверяется ещё раз **после** merge — в одноразовом дереве от нового HEAD;
7. `submit` + `accept` идут подряд в одном процессе: сам раннер окна «принять невлитое»
   не оставляет. Отдельная волна `--wake`, идущая параллельно, может успеть забрать событие
   до `accept` и разбудить лида по уже закрытой задаче — это шум, а не порча: `accept`
   отменит только ещё не забранное событие.

Без проверок команда не работает: `--no-gate` отвергается как `invalid_input`, пустой
`checks` — как `no_checks`. Это намеренно: `accept` требует `verification.status="passed"`, а
ключом к нему может быть только настоящий gate.

| Исход | Что происходит |
|---|---|
| gate упал | ветка попытки сохраняется, `submit(failed)` + комментарий, задача в `review`, `accept` откажет |
| коммит не удался | `block(reason)`, задача в `blocked`, лид получает пробуждение |
| merge конфликтует | `submit(failed)` + комментарий с именем ветки, задача в `review` |
| post-merge gate упал или упал сам процесс проверки | merge откатывается к коммиту, который был до него, задача в `blocked`; если слияние было уже сделано раньше, проект не трогается; если откат не удался, это написано в причине |
| агент не ответил | `block(reason)`, коммита нет |
| прошлый прогон умер | любой следующий командный прогон (не обязательно той же команды) видит метку о падении (`.deus/crashed-run.json`, она переживает и чужие прогоны) и переводит в `blocked` те `running` задачи, у которых раннерный `execution_ref` (`run-…/bt-…`); причина называет прогон, `git log --grep` и ветки. Продолжения нет, только `retry`/`cancel`. Задача, начатая руками через `--board-task start`, не трогается; если lock удалили руками, прогон только предупредит. |

Exit-коды: `0` — все задачи `done` (или брать было нечего); `2` — есть `review`/`blocked`,
прогон прерван (`skipped: interrupted`), в очереди остались задачи (`waiting`) или есть
`awaiting_spec` — в каждом случае человеку есть что решать; `1` — ошибка прогона
(не git, грязный проект, нет проверок, занято) или сработавший потолок стоимости
(`--max-cost`).
Строка итога печатает `waiting=<n>` и `awaiting_spec=<n>`: `waiting` — сколько задач
команды ещё ждут своей очереди (например, из-за незакрытой зависимости), а
`awaiting_spec` — сколько карточек ждёт спецификации; `awaiting_spec` в `waiting` не
входит. Задачи, которые уже попали в строки `task:` (в том числе остановленные потолком
стоимости), в `waiting` не дублируются. Ready-путь команды (`selectReadyTasks`,
`planTeamTasks`, счётчик `awaitingSpec`) видит все задачи команды — старый потолок
`limit: 1_000` у него снят; `waiting`, `review` и recovery сохраняют потолок 1000
(см. SPEC §5.3). При непустом exit code печатается готовая `resume:`-команда с тем же
run id и путь `artifacts:` к checkpoint. Прогон требует чистого проекта
(`error: dirty_worktree`) и один на проект (`.deus/run.lock`, `error: run_busy`). Тот же lock
берёт и обычный прогон пайплайна: они пишут один `projectDir`, один git index и один каталог
`worktrees`, поэтому два прогона в проекте разведены по времени, а не по удаче. Если lock
остался от процесса, который уже мёртв, раннер перехватит его сам; если pid переиспользован
другим процессом, файл придётся удалить руками. `--board`, `--board-task`, `--wake`,
`--wake-status` и `--smoke` lock не берут и работают во время прогона; `--plan-only` берёт — он
запускает агента в каталоге проекта.

Что делать с `review`: `--board-task rework --board-id … --board-note "…"` вернёт задачу в
работу (следующий прогон запустит новую попытку); `--board-task cancel` закрывает её. `blocked` лечится
`--board-task retry` (или `cancel`). Стоимость прогона печатается в итоговой строке.

Флаги, меняющие смысл прогона (`--no-merge`, `--json`, `--cleanup`, `--direct`, `--pipeline`,
`--worktree`, `--baseline`, `--no-gate`), вместе с `--team-run` отвергаются: иначе они молча не
действовали бы. `--max-cost` и `--no-max-cost` разрешены. Перед новой работой известная
сумма `>= cap` останавливает run; после executor unknown или сумма `> cap` завершает
текущую задачу ошибкой. Точное равенство разрешает текущему gate/merge, но не запускает
следующую задачу. Уже запущенные parallel-задачи могут завершиться, поэтому overshoot
ограничен размером пула. Ранний cost-stop оставляет branch, worktree и review evidence —
sweep их не удаляет.

Границы: проверки в параллельных деревьях делят `node_modules` через симлинки — они должны
быть read-only; merge и post-gate сериализованы; ветки неудачных попыток остаются видимыми и
автоматически не удаляются; без `--team-auto-lead` набор задач фиксируется на старте, поэтому
цепочка зависимостей `B depends A` доедет вторым прогоном (с авто-лидом — тем же прогоном,
пока хватает `--team-max-rounds`);
`--resume` продолжает только team-checkpoint: pipeline `run.json` и `team.json` чужой
команды отвергаются до первой сессии;
проверки идут до коммита, поэтому файлы, которые проверка переписала (форматтер, снапшоты),
попадают в коммит вместе с работой агента; фильтр секретов — эвристика по именам файлов
(`.env*`, `*.pem`, ключи), а не гарантия.

## Resume команды

`deus --team-run --team-name <name> --resume <runId>` продолжает тот же прогон, а не
начинает новый: run id, каталог `.deus/runs/<runId>/`, имена worktree и веток не меняются.
До первой сессии проверяются id (`invalid_input`), принадлежность команде и тип checkpoint:
чужой `team.json` — `invalid_input`, pipeline `run.json` — `invalid_checkpoint`.

`.deus/runs/<runId>/team.json` — evidence прогона: teamId, модель, checks, запрошенные
`--team-tasks`, задачи с итогом попытки, `agentUsage` (расход и число сессий по агенту),
`summary.awaitingSpec` (сколько карточек на паузе `awaiting_spec`) и terminal summary.
Доска остаётся source of truth для статуса задач; файл пишется
атомарно после каждой задачи и в конце. Нет файла, но id валиден — resume идёт по доске
с предупреждением. По `agentUsage` team проверяет `budget` агента до задачи и продолжает
счёт после resume; чекпоинт без него даёт предупреждение и начинает с нуля.
Глобальный `--max-cost` тоже продолжается: `summary.cost` и `summary.leadCost` — суммы
всего прогона, а не текущего вызова; повторный resume не обнуляет потолок. Если в
чекпоинте стоимость неизвестна, новая работа с `--max-cost` не начинается.

Что делает resume:

- `running` задачи с runner-owned `execution_ref` **своего** run id переводятся в `blocked`
  (причина: прошлый прогон не закончил, плюс `git log --grep` и ветки). Это recovery, а не
  продолжение мёртвой сессии; чужие run id не трогаются, их разбирает их собственный resume.
  Stale lock или `crashed-run.json` по-прежнему включают recovery по всему проекту.
- `done` задачи не запускаются, не принимаются и не мержатся повторно: ветка, уже влитая
  до падения, не даёт второго merge.
- `blocked` лечится явным `--board-task retry`: новый attempt, новое дерево и ветка от
  текущего HEAD; diff прошлой ветки всё равно попадает в промпт, даже если `block` очистил
  artifacts — ветка ищется в git (`deus/t-<task>-*`, старшая попытка).
- `review` ждёт решения (человека или авто-лида), resume его не форсирует.
- деревья, оставшиеся от упавшей попытки того же run id, не удаляются: в них может быть
  незакоммиченная работа. Sweep убирает только то, что создал текущий resume.
- при непустом exit code печатается готовая `resume:`-команда и `artifacts:`.

## Цикл доработки

`rework` возвращает задачу в `backlog` и увеличивает номер попытки. Цикл ведёт **раннер**, а не
старая сессия: следующий `--team-run` берёт задачу, режет новое дерево от текущего HEAD (уже
с влитыми изменениями) и запускает новый attempt.

- примечание ведущего (`--board-note`) попадает в промпт следующей попытки и стоит **выше**
  цели: если они расходятся, агент обязан следовать примечанию (цель — то, что как раз
  отклонили);
- туда же идёт diff ветки прошлой попытки — агент продолжает, а не начинает вслепую;
  неудачная по gate попытка тоже оставляет ветку (она никогда не вливается);
- старая сессия **не будится**: её дерево принадлежит прошлой попытке и его никто не смерит;
- число доработок ограничено (`--team-max-attempts`, по умолчанию 3): считаются именно
  `rework`, поэтому ручной `retry` бюджет не тратит; исчерпавшая бюджет задача блокируется с
  причиной и списком веток попыток;
- улики прошлой попытки (`summary`, `artifacts`) остаются на доске, чтобы было видно, что
  именно вернули; если `--board-note` не передан, в промпт идёт вердикт раннера
  (`gate failed: …`, `merge conflict: …`) из `result_summary`;
- прогон убирает в конце **только свои** деревья (`t-…-<run>`, `baseline-<run>`,
  `scratch-<run>-*`); деревья других прогонов, пайплайна и прошлых попыток остаются — их видно
  и можно разобрать. `--resume` сохраняет и деревья упавшей попытки того же run id.
  `--team-keep-worktrees` оставляет и свои.

```bash
deus --board-task rework --board-id bt-… --board-note "нужны номера строк"
deus --team-run --team-name coding --team-max-attempts 3
```

## Авто-лид

`--team-auto-lead` убирает человека из середины цикла: после пула раннер собирает улики по
каждой задаче в `review` — упавшие проверки с их выводом, diff ветки попытки, прошлые
замечания, вердикт раннера — и спрашивает советника, вернуть задачу в работу с конкретным
замечанием или отдать человеку.

- советник **не** агент с инструментами: сессия создаётся с `deny` на `read`, `edit`, `shell`,
  `subagent` и сеть, а ответ — один JSON-объект. Раннер его проверяет и применяет сам;
- решений два: `rework` и `escalate`. Принять задачу советник не может: `accept` требует
  настоящего gate от раннера;
- `blocked` он не разбирает: это инфраструктура, её лечит человек;
- замечание — одна короткая строка без переводов строк, фенсов, ссылок и опасных команд. Всё,
  что не прошло проверку (мусор вместо JSON, несколько объектов, `git push`, пустая заметка),
  становится `escalate`, а не догадкой;
- повторять прежнее замечание нельзя: совпало — задача уходит человеку;
- цикл кончается, когда разбирать нечего, исчерпан бюджет доработок (`--team-max-attempts`),
  круги (`--team-max-rounds`) или деньги (`--max-cost`);
- круги считаются пулами, поэтому при `--team-max-rounds 1` авто-лид не вызывается: исправлять
  в этом прогоне всё равно нечего. То же при `--team-max-attempts 1` — бюджет не оставляет
  места ни одной доработке; раннер пишет об этом в лог;
- стоимость советника входит в общий `cost` и печатается отдельно как `lead=~$…`.

```bash
deus --team-run --team-name coding --team-auto-lead --team-max-rounds 3 --max-cost 2.5
```

Границы: советник видит только переданные улики, а не репозиторий и не переписку воркера;
исполнитель работает под общей политикой проекта, поэтому замечание — не песочница: опасные
команды в нём отсекаются списком, а не изоляцией.

## Swarm: bounded read-only investigation

`--swarm` исследует конкурирующие гипотезы, не трогая код, git и доску. Это отдельный
раннер: у него нет worktree, merge, claim и board-записей.

```bash
deus --cwd /path --swarm --agent architect --swarm-agents architect,reviewer \
  "почему gate падает на неизменённом diff?"
```

- Входной агент — `--agent` (по умолчанию `build`), allowlist — `--swarm-agents`;
  без флага список равен входному агенту. Неизвестный живой агент — `unknown_agent` до
  первой сессии.
- Каждая сессия работает в каталоге проекта с `deny` на `edit`, `shell` и `subagent`;
  `read` остаётся доступен. Файлы, git и доска не меняются.
- Узел возвращает один JSON-объект: `continue` (тот же агент с новым контекстом),
  `handoff` (только в allowlist) или `final` со структурированным отчётом
  (`summary`, `findings[]`, `evidence`, `openQuestions`). Невалидный ответ — `failed`,
  а не догадка.
- Лимиты: `maxHandoffs` (3), `maxIterations` (8), `executionTimeoutMs` (900000),
  `nodeTimeoutMs` (120000). Флаги `--swarm-*` перекрывают `deus.json.swarm`; нулевые
  и нецелые значения отвергаются до первой сессии.
- Повтор ориентированного handoff `from→to` останавливает swarm. Любой лимит без
  `final` — `failed` с partial report, не `succeeded`. Под `--max-cost` узел с
  неизвестной стоимостью тоже останавливает прогон.
- До и после прогона сравнивается fingerprint `HEAD`/status/diff/untracked
  (`.deus` исключён). Изменение дерева — `failed` с warning. На время прогона берётся
  общий project lock, чтобы соседний team/pipeline не менял дерево под чтением.
- Артефакты: `.deus/runs/<runId>/swarm.json` и `swarm.md`, перезаписываются после
  каждого узла, поэтому abort оставляет evidence. Session id попадают в `run.json`.
- Код выхода: `0` — есть `final` и дерево не изменилось, `1` — всё остальное.
  `--resume` у swarm нет: это ограниченный прогон, а не чекпоинт.

Модели: явный `--model` главнее всего; иначе профиль по роли → frontmatter агента →
модель прогона. С `--max-cost` preflight проверяет все модели allowlist и требует
известную цену.

## Пробуждения (wake)

Завершение задачи должно само доходить до того, кто обязан действовать. Outbox живёт в той
же `board.db` (`wake_events`), потому что событие и смена статуса обязаны коммититься одной
транзакцией: падение между ними не теряет пробуждение.

| Переход | Событие | Кто получает |
|---|---|---|
| `submit` (`running → review`) | `task/review-ready` | ведущий |
| `block` (`→ blocked`) | `task/blocked` | ведущий |
| `rework` (`review → backlog`) | `task/reworked` (запись на доске) | никого не будят: цикл ведёт раннер |
| `accept`/`retry`/`cancel` | — | никого не будят |

`accept`/`retry`/`rework`/`cancel` гасят ещё не доставленные события этой задачи (`cancelled`),
кроме той, что доставляется прямо сейчас: иначе ведущего разбудят по задаче, которая уже
закрыта. `rework` никого не будит: примечание остаётся в событии `task/reworked`, а следующая
попытка забирает его при запуске (см. «Цикл доработки»). Строки `task/rework`, оставшиеся от
старых сборок, отменяются при следующем `claim`.

Дедуп — уникальный `dedup_key` (`<event>:<task>:<attempt>`), он переживает рестарт.
Забрать событие может один: CAS по `pending` + аренда 60 с; просроченную аренду перехватывает
следующий проход, а событие, которое доставляется прямо сейчас, sweep не трогает. Событие
старше дедлайна (по умолчанию час) закрывается как `expired`, а не доставляется с опозданием.
Ошибка доставки даёт backoff (1, 2, 4, 8 мин) и после пяти попыток переводит событие в
`failed` с причиной; `failed` автоматически не оживает.

Адрес ведущего хранится в `.deus/team-lead-session.json`:

```bash
node --import tsx src/v2/cli.ts --wake-register <sessionID> --cwd <project>
```

Регистрация проверяет, что сессия читается, и работает даже при включённом kill-switch.
Если адреса ещё нет, событие **не сжигает попытки**: оно откладывается с причиной и остаётся
`pending`, а после регистрации подхватывается в начале следующей волны — ждать отложенного
повтора не нужно.

Доставка только ставит сообщение в очередь сессии (`wait: false`) — волна не блокируется на
ходе агента. **Жёсткие** потолки: число доставленных сообщений (склеенная пачка — одно
сообщение) и wall-clock. **Стоимость мягкая и считается по волне, а не по всей истории:**
при отправке в `wake_batches` сохраняются baseline, токены и модель; `reconcileCosts` позже
считает дельту. Поэтому накопленный за неделю расход не блокирует очередь, а
`--wake-max-cost 0` останавливает волну до первой доставки. Стоимость склеенной пачки
считается один раз, а не по числу событий. Если провайдер заявляет `cost: 0` даже на платной
модели, дельта токенов оценивается по сохранённой модели сессии.

Стоимость пачки имеет три состояния: `pending` (ход ещё может не начаться), `known` (finite
число, включая известный free-zero) и `unknown` (получить/атрибутировать стоимость не удалось).
Unknown не показывается как `$0.0000`: волна продолжается с явным warning, а
`--wake-status` печатает `pending_cost_batches` и `unknown_cost_batches`. Известная сумма
`>= --wake-max-cost` по-прежнему останавливает следующую доставку. Поздний reconcile может
уточнить `unknown → known`.

События одному адресату в окне 30 с (в обе стороны) склеиваются в одно сообщение (до 10
задач), но каждая строка помечается `delivered`. Исчерпанный потолок даёт исход
`budget_exhausted` и оставляет остаток в `pending` — молчаливого вытеснения нет. `prune()`
чистит терминальные события вместе с задачами и удаляет batch без оставшихся ссылок.

Перед первым prompt runner сохраняет отдельную batch: устойчивый `prompt_id` (`msg_...`),
точный текст, адресата, baseline и модель. После crash или `deliveryUnknown` повтор
использует тот же id и текст. OpenCode 2.4.2 возвращает уже принятое сообщение без второго
prompt, поэтому окно «prompt принят → outbox commit не завершён» больше не создаёт дубль.
Терминальный `failed` наступает после исчерпания обычных попыток. Потеря аренды старым
воркером не выключает очередь: завершить ту же пачку имеет право только новый claim token.

Kill-switch: `.deus/wake.disabled` или `DEUS_WAKE=0`; проверяется перед каждой доставкой
(dry run ничего не доставляет). Если возможная доставка не может быть записана в outbox,
волна останавливается и включает `.deus/wake.disabled`. Схема outbox версии 4 мигрирует
из v3 атомарно; `--wake-status` умеет читать v3 без миграции. In-place downgrade не
поддерживается: перед production-миграцией нужна резервная копия.

```bash
node --import tsx src/v2/cli.ts --wake --cwd <project>          # одна волна
node --import tsx src/v2/cli.ts --wake-status --cwd <project>   # очередь, read-only
```

`--wake` не создаёт базу по опечатке в `--cwd`: если доски ещё нет, он просто сообщает об
этом. `--wake-status` на базе, созданной до появления outbox, пишет «outbox is not created
yet» вместо SQL-ошибки.

## Сообщения в сессию

Адрес сессии — её `sessionID`; он сохраняется в `run.json` для каждого шага, поэтому к
сессии можно вернуться после рестарта. `followUp` отправляет ещё один ход в существующую
сессию с явным `delivery: "queue"`: по умолчанию ждёт ответ, `wait: false` только ставит
сообщение в очередь.

Ответ ищется **после границы нашего user-сообщения** (его id возвращает `session.prompt`) и
**до начала следующего блока**: `user`, `synthetic`, `system`, `shell` или `compaction`.
Поэтому ни вывод текущего хода, ни `stop` следующего (в том числе синтетического) не
подставляются как наш ответ, а если наше сообщение так и не появилось — это таймаут, а не
чужой текст. Информационные сообщения вроде `idle` или `model-selected` ход не обрывают.

Сообщение в работающую сессию не вклинивается в генерацию: сервис выполняет его после
текущего хода. Это очередь, а не перехват. Если после admitted сообщения 60 с нет ни нового
assistant, ни роста токенов — `failed` («провайдер молчит или сообщение в очереди»).

Общий таймаут — 120 s, причём абсолютный deadline начинается до snapshot. Таймаут или
abort во время ожидания уже принятого сообщения оставляет `delivered=true`; timeout/abort
самого `session.prompt` после начала вызова даёт `deliveryUnknown=true`, а не подтверждённую
доставку. Без устойчивого id авто-повтора unknown prompt нет; wake сохраняет id до отправки
и повторяет тот же prompt. Если сигнал уже отменён **до** отправки, сообщение не отправляется
вовсе. Отмена во время ожидания не прерывает сам ход. Пустой текст
отклоняется до отправки. Ответ обрезанный провайдером (`finish: "length"`) считается ошибкой,
а не успехом, но частичный текст возвращается вместе с ошибкой. Стоимость хода — дельта от
границы нашего сообщения; неизвестная table price оставляет `cost=undefined`, а не ноль.

`messageTask` находит сессию задачи по `execution_ref` (`run-…/step-id` → `run.json`); при
нескольких шагах с одним id берётся **последний с непустым `sessionID`**, а id прогона
должен иметь вид `run-[A-Za-z0-9]+`. Если переданы `board` и `actor`, доставленное сообщение
пишется в `task/message` — даже когда ответа не дождались. Сбой записи в доску не теряет
ответ: он возвращается с `boardLogged: false` и причиной в `boardError` (поле `error`
остаётся только за провалом самого хода). Без `actor` событие не пишется, и это тоже видно
в `boardError`. Комментарии разрешены и в закрытой команде.

`followUp` используется wake и `messageTask` и принимает опциональный стабильный `id`.
Wake всегда передаёт сохранённый id; `messageTask` обычно оставляет service-generated id.
Стоимость follow-up возвращается вызывающему, а durable batch/cost accounting живёт в outbox.

## Чекпоинты и артефакты

```
<project>/.deus/
├── runs/<runId>/
│   ├── run.json          # состояние, шаги, стоимость, план, apply
│   ├── run.md            # сводка
│   ├── questions.md      # открытые вопросы SPEC, принятые при approval
│   ├── plan.json         # план, если работал планировщик
│   ├── planner.md
│   ├── conflict-resolution.md
│   ├── step-00-plan.md
│   ├── step-01-implement.md
│   ├── step-01-implement-attempt-1.md
│   └── step-02-review.md
├── runs/<stackRun>/<taskId>/   # stack-карточка phase 2b
│   ├── card.json         # phase/status, approval, hash, usage; единственный writer
│   ├── SPEC.md
│   ├── PLAN.md
│   ├── plan.json
│   ├── discover-attempt-N.md
│   ├── plan-attempt-N.md
│   └── plan-review-attempt-N.md
└── worktrees/<runId>/    # изолированное дерево
```

`run.json` обновляется после планировщика, после каждой неудачной попытки и после каждого
шага. Любая повторная попытка (gated-шаг, план, plan review) сохраняется отдельным файлом
`*-attempt-N.md`; файл без суффикса — последняя попытка, вытесненная из него — предыдущая.
В checkpoint есть `costKnown`/`priorCostKnown`: unknown первой попытки не исчезает после
известной следующей. В `run.json` stack лежит `agentUsage` — расход и число открытых
сессий по каждому агенту; старый чекпоинт без него собирается из шагов с предупреждением.
Step-артефакт печатает `- Cwd:` только когда cwd отличается от `workDir`.

Для stack-карточки отдельный durable checkpoint — `card.json` в каталоге
`.deus/runs/<stackRun>/<taskId>/`; его пишет только `card-checkpoint`, атомарно и
через CAS по hash файла. `run.json`/`team.json` его не заменяют, а `Board` его не
читает: доска знает только `flow`/`stack_run`, фазу показывает `--board`
read-only. Детали полей и recovery — в разделе «Stack-карточки».

## Модель и стоимость

По умолчанию:

```
opencode-go/hy4-flash-free#high
```

Бесплатный вариант Hy4 Flash от OpenCode Go, стоимость $0. Переопределить:
`--model opencode-go/deepseek-v4.1-flash#high` (платный) или
`--model tokenharbor/deepseek-v4.1-flash#high`.

Стоимость трёхзначная: известный ноль, известное число и `unknown`. Явно бесплатными
считаются `opencode-go/hungerg-free`, `opencode-go/hy4-flash-free`,
`tokenharbor/deepseek-v4.1-flash:free` и `bonsai/bonsai`. Положительная finite cost провайдера старше таблицы;
иначе раннер использует finite tokens и таблицу цен (`src/v2/pricing.ts`). Платная модель
без tokens, неизвестная модель без reported cost и invalid numerics дают `unknown`, а не
`$0.0000`. Стоимость повторных попыток суммируется, unknown переживает retries и resume.

`--max-cost 0.05` задаёт агрегатный порог остановки (stop threshold), а не жёсткий
потолок. Неизвестная модель/стоимость с cap отклоняются до новой сессии;
`maxCost=0` не запускает работу. Перед новой работой `knownSpent >= cap` — стоп,
после текущей операции unknown или `knownSpent > cap` — fail; точное равенство
разрешает завершить текущий gate/merge. Перелёт одной сессии возможен, жёсткий
потолок не обещается. `--no-max-cost` явно отключает глобальный cap из
`deus.json`/CLI.

В phase 2c ledger stack-карточки (`card.json.usage`) сходится с `team.json` через
pending/complete-записи и exactly-once `appliedUsageKeys`: новый complete-ключ
добавляет стоимость в `summary.cost`/`agentUsage` один раз, прошлый ledger виден
cap-гейту. `appliedUsageKeys` optional: отсутствие = `[]`; `invalid_checkpoint`
только у битой формы (не массив строк) и дубликата. Unknown-запись
остаётся `unknown`, а не `$0`. `--max-cost` — порог остановки: новая платная сессия
не стартует при известной трате ≥ cap, unknown останавливает прогон; возможен
перелёт одной сессии.

## Границы доверия

`deus` рассчитан на личный запуск: агенты — ваши, задачи — ваши, диффы вы смотрите. Ниже — что
из этого следует, чтобы система не приписывала себе защиту, которой у неё нет.

- **Доска — журнал, а не доказательство.** `--board-task submit --board-gate passed` записывает
  вердикт вызывающего, `accept` его принимает. Любой процесс с shell и доступом к
  `.deus/board.db` может поставить задаче `done`. Вердикт гейта доверенный ровно настолько,
  насколько доверен тот, кто запускает.
- **`spec-ready` — UX-гейт, а не проверка.** Для обычной карточки переход в `backlog`
  не читает и не сверяет `SPEC.md`: нет hash, approval, модели, сессии и расхода;
  `attempt` не меняется. Для stack-карточки он сверяет `card.json`, подтверждает
  `Status:` и пишет approval/hash, но остаётся бесплатным и не является gate
  качества: следующая сессия всё равно проверит hash контракта.
- **`.deus` и `.git` доступны агенту.** «Не трогай `.deus/**`» в промпте — просьба. Политика прав
  ограничивает инструменты модели, но не подпроцессы, которые она запускает.
- **Гейт исполняет код агента.** `checks` берутся из `deus.json`, команды по умолчанию —
  `npm test` из worktree. Агент тем самым определяет, что значит «проверки прошли»: правка
  `package.json` или `deus.json` делает gate зелёным и влияет на следующий прогон. `git commit`
  исполняет хуки из общего `.git/hooks`.
- **Секреты.** Фильтр при коммите — эвристика по именам файлов, не гарантия. В окружении проверок
  виден весь `process.env`.
- **Что это значит на практике.** Не запускайте `deus` на репозиториях и задачах, которые не
  готовы отдать модели со своими правами. Настоящая граница — только изоляция процесса:
  контейнер или отдельный uid, запись лишь в worktree, проект read-only, сеть выключена,
  `$HOME` замаскирован. Внутри одного uid такой границы нет.
- **Lock — от одновременных прогонов, не от злонамеренного.** Любой процесс с shell может
  удалить `.deus/run.lock`; защита строится на pid и живёт в пределах одной машины.
- **Что система всё-таки гарантирует.** Пока запуск честный: `done` ставится только после merge и
  post-gate; попытки не делят дерево; упавший gate не мержится; авто-лид не имеет инструментов и
  не может принять задачу. Это гарантии от ошибок, а не от злонамеренного агента.

## Ограничения текущего среза

- Планировщик недетерминирован: два запуска на одну задачу дадут разные планы.
- Нет параллельных шагов и DAG: шаги идут строго по очереди.
- Stack-карточка проходит implementing/verifying/closing и внешний
  commit/merge/post-gate/submit/accept; `done` только после passed-гейта.
  Cost идёт через pending/complete ledger и агрегатный cap: жёсткий потолок
  `--max-cost` не гарантируется, возможен перелёт одной сессии.
- Холодный старт: первый `--team-run` на новом каталоге может получить неполный
  scoped `agent.list`. Если выбрана stack-карточка и не хватает обязательной
  роли, CLI делает ровно **один** повтор discovery (`agent.list` и список
  агентов вместе). Если роль так и отсутствует — та же ошибка до claim; сессий,
  трат и мутаций доски/card нет.
- Сравнение с baseline — эвристика: идентичный нераспознанный вывод считается pre-existing, изменившийся — падением. Нестандартный reporter может дать ложное падение, но не ложный зелёный. Timeout любого check — всегда провал. Fatal-сравнение построчное: изменившееся сообщение pre-existing ошибки считается новым fatal.
- Checks, создавшие неигнорируемые файлы вне конфликтов, блокируют авто-мерж — by design.
- Permission-запрос, на который reply не удался 5 раз, остаётся без ответа и ждёт step timeout.
- Если сессия исчезла до подсчёта, стоимость шага не подтягивается.
- `external_directory: deny` отрезает агенту и глобальные skills/config (`~/.agents`, `~/.config/opencode`).
- Если check делает `git add` вне конфликта, это не видно проверке и может попасть в merge-commit; отменённый merge оставляет untracked-файлы checks в проекте.
- Авто-abort незавершённого merge может отбросить ручные правки, если ты разрешал конфликты, но не коммитил.
- При timeout проверки убивается только shell, дочерние процессы (`npm test` в watch-режиме) могут остаться.
- Стоимость при жёстком падении процесса между шагами может быть недосчитана.
- untracked-файлы не показываются в diff для review (только имена в `git status`).
- Policy-файл с широким `{"match":".*","decision":"allow"}` ослабляет встроенные запреты.
- Секреты и `.env` в worktree не копируются: проверки, которым нужны реальные креды, могут не пройти.
- Разрешение конфликтов делает агент: при противоречивых намерениях он может выбрать неверную сторону. Checks обязательны, review лишь рекомендует — его вердикт не парсится.
- Resolver правит только конфликтные файлы; `.git`, `.deus`, `node_modules`, секреты и внешние пути запрещены. Checks, создавшие файлы вне конфликтов, блокируют авто-мерж.
- Permission-запросы дочерних subagent-сессий не опрашиваются: раннер отвечает только за корневую сессию.
- Ветка `deus/<runId>` после мержа остаётся; удалить: `git branch -d deus/<runId>`.
- KB/smart-context из старого deus не подключены к V2-раннеру.
- Сессии по умолчанию сохраняются для отладки. Их можно удалить через TUI/API.
- Swarm не возобновляется: `--resume` к нему не применяется, а `swarm.json` — evidence, не чекпоинт. Fingerprint ловит изменение дерева, но не гарантирует, что агент не прочитал секрет, разрешённый политикой.
- `--pipeline auto` берёт список агентов у сервера. Если для каталога он пуст, используется серверный дефолт; если пуст и он — run падает до планировщика (`no agents available for <dir>`). Планировщик видит только этот список, поэтому проектные агенты, которых сервер не отдал, ему недоступны.
- Коммит из worktree делает `git add -A`, но перед коммитом раннер отказывается от путей, похожих на секреты (`.env`, `.envrc`, `*.pem/key/p12/pfx`, `id_rsa`, `.ssh/.aws/.gnupg`): прогон завершается `refusing to commit secret-like files`, изменения остаются в worktree.

## Тесты

```bash
npm run typecheck
npm test
```

Юнит-тесты покрывают порядок шагов, подстановку `{task}/{prev}`, resume, лимит
стоимости, abort, permission-политику, конфиг, baseline и retry, планировщик,
идемпотентный apply, разрешение конфликтов, реестр агентов, доску задач, follow-up в сессию
и outbox пробуждений.
Реальный smoke:

```bash
npm run v2:smoke
```

## Файлы

| Файл | Назначение |
|---|---|
| `src/v2/client.ts` | Подключение к общему V2-сервису, разбор `provider/model#variant` |
| `src/v2/executor.ts` | Одна сессия: prompt, permission, ожидание, финальный ответ |
| `src/v2/pipeline.ts` | Шаги, gate-retry, чекпоинты, resume, артефакты, стоимость |
| `src/v2/pipelines.ts` | Определения `build`, `fix`, `audit` |
| `src/v2/planner.ts` | Промпт планировщика, валидация плана, `--plan-only` |
| `src/v2/gate.ts` | Запуск проверок, baseline и сравнение падений |
| `src/v2/config.ts` | `deus.json` и автоопределение проверок |
| `src/v2/apply.ts` | Коммит worktree, авто-мерж и разрешение конфликтов |
| `src/v2/permissions.ts` | Политика разрешений |
| `src/v2/registry.ts` | Реестр агентов: чтение шапки `.opencode/agents/*.md`, роли, бюджеты, модель на агента |
| `src/v2/board.ts` | Доска задач: SQLite, статусы, flow/stack_run, CAS-аренда, зависимости, события |
| `src/v2/board-graph.ts` | Чистый построитель графа team-задач для `--board-graph`: узлы, слои, ready/waiting, циклы |
| `src/v2/board-ready.ts` | Единый предикат готовности задачи для `selectReadyTasks` и графа доски |
| `src/v2/card-checkpoint.ts` | Единственный writer `card.json`: атомарная запись, CAS, валидация фаз/status/usage |
| `src/v2/card-stack.ts` | Mini-stack phase 2b: discover, approval/hash, planning, plan review, implementing/verifying/closing |
| `src/v2/stack-card.ts` | Чистые helpers mini-stack: fingerprint/diff worktree, роутинг и модель карточки, артефакты |
| `src/v2/team.ts` | Coding team: claim, worktree, gate, serialized merge, auto-lead, stack-маршрут и recovery |
| `src/v2/team-state.ts` | Team checkpoint `.deus/runs/<runId>/team.json`: resume и audit |
| `src/v2/swarm.ts` | Bounded read-only swarm: handoffs, лимиты, loop detection, отчёт |
| `src/v2/fanout.ts` | Mode A: раскладка пула, манифест и слоты чекпоинта, детерминированный code fan-in, progress и блок `## Fan-out` в `run.md` |
| `src/v2/store.ts` | Владелец `board.db`: WAL, busy timeout, идемпотентные миграции |
| `src/v2/wake.ts` | Outbox пробуждений: dedup, аренда, волна, потолки, kill-switch |
| `src/v2/sessions.ts` | Адрес сессии, follow-up, резолв задачи доски в сессию |
| `src/v2/pricing.ts` | Оценка стоимости по токенам |
| `src/v2/worktree.ts` | Создание/удаление worktree и линк `node_modules` |
| `src/v2/stack.ts` | Stack-пайплайн: роли architect→verifier, SPEC/PLAN, gate, стоимость |
| `src/v2/stack-plan.ts` | `PLAN.md`/`plan.json`: разбор и валидация карточек, лимит карточек |
| `src/v2/roles.ts` | Пять фиксированных stack-ролей и mechanical executor, их права |
| `src/v2/model.ts` | Разбор `provider/model#variant`, профили моделей, валидация |
| `src/v2/agents.ts` | Живой `agent.list` → PlanAgent/AgentRef для моделей и assignee |
| `src/v2/block.ts` | Machine-readable `BLOCKED`-отчёт реализатора: defect, evidence, fix |
| `src/v2/verdict.ts` | Типы verdict/findings, разбор JSON-вердикта |
| `src/v2/workspace.ts` | Read-only/write overlay шага, cwd сессии, `WorkspaceError` |
| `src/v2/lead.ts` | Auto-lead: заметки, решения, deny-правила сессии, merge/gate из вердикта |
| `src/v2/gitflow.ts` | Git plumbing: коммит worktree в ветку и безопасный merge |
| `src/v2/lock.ts` | Один прогон на проект: advisory lock |
| `src/v2/http.ts` | Дедлайны HTTP-запросов, `RequestTimeoutError` |
| `src/v2/types.ts` | Общие типы: `PermissionRule`, `PipelineStepDef` и др. |
| `src/v2/cli.ts` | CLI |
