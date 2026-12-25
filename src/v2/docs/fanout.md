# Fan-out режимы A, B и C1

Opt-in режимы: `plan_review` и `verify` могут выполниться N read-only сессиями
одной волной, а их вердикты сводит код (режим A); фаза `planning` может
выполниться N сессиями планера-кандидатами, а победителя выбирает судья-rubric
и код (режим B); принятый план может быть разложен адаптером в набор задач
dоски без запуска сессий (режим C1). Настраивается через `deus.json`; у
режимов A/B CLI-флагов нет, у C1 запуск — командой `--board-from-plan`. `n=1` (или отсутствие блока) выключает режим для фазы
и оставляет прежнее поведение.

## Config

```json
{
  "fanout": {
    "review": { "n": 3, "partition": "area", "seed": 0 },
    "verify": {
      "n": 3,
      "partition": "angle",
      "angles": ["spec", "regressions", "state", "security"],
      "seed": 1
    },
    "plan": { "n": 3, "select": "rubric" },
    "implement": { "mode": "C1", "maxParallel": 3 }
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
- Неизвестные ключи внутри `fanout`/`review`/`verify`/`plan`/`implement` —
  ошибка до первой сессии. `fanout.implement` — режим C1 (см. раздел ниже):
  он принимается как opt-in адаптера план → доска, а не как фаза fan-out.
  `fanout.plan` — см. раздел «Режим B» ниже; он независим от `review`/`verify`,
  комбинация B+A разрешена.
- Смена `n`/`partition`/`seed`/`angles` при активном манифесте на resume —
  `invalid_input` до сессии; манифест авторитетен.

## Раскладка

Пул циклически сдвигается на `seed mod len(pool)` и делится на `n` непрерывных
кусков: `start_i = floor(i * len / n)`, `end_i = floor((i + 1) * len / n)`.
Каждый элемент пула попадает ровно в один узел, размеры кусков отличаются не
более чем на единицу. Одинаковые `(pool, n, seed)` дают одинаковую раскладку;
`seed` меняет только то, какой узел получает какой кусок. Раскладка пишется в
checkpoint до первой сессии и на resume не пересчитывается.

## Исполнение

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

## Стоимость и checkpoint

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

## Fan-in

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

## Review-round и режим A

Если прогон привязан к раунду ревью (`run.json.reviewRound`), fan-out A раздаёт
всем узлам волны один и тот же запинованный пакет: в промпт каждого узла
добавляется блок «Пакет ревью» с `taskDir`, `round` и `packetSha256`. Результаты
линий остаются отдельными файлами `<lane>.json` в task-dir; сводку делает код по
правилам дедупа выше (`fanInLaneFindings`), без отдельной сессии-сводки.
Resume отказывает до любого шага при изменившемся пакете
(`review_round_packet_changed`) или перепривязке к другому task-dir/раунду
(`review_round_rebind`); `card.json` не пишется (single writer —
`card-checkpoint.ts`). Непривязанный прогон получает байт-идентичный промпт и
прежний checkpoint. Команды раунда (`freeze|packet|verify|record`) — см.
[pipelines.md](pipelines.md#пакет-ревью-и-квитанции-раундов-review-round);
`stats`, `--deliver` и `scaffold` не реализованы.

## Routing, blocked и resume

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

## Артефакты и наблюдаемость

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

## Режим B — best-of-N план

Режим B работает только на **initial**-входе в фазу `planning` в stack.
Повторный вход после `plan_review: changes_requested` и любая лимитная
переделка идут существующим одиночным планером (Q7): без волны, без судьи,
с `reworkFeedback` как сейчас; `planRework` списывается один раз за возврат
из ревью, а `planLimitRework` живёт только в одиночном пути (`n=1` и
переделка). Волна при `n>1` его не выставляет.

### Config: `fanout.plan`

- `n` — целое `1..5`, по умолчанию `1` = выключено: нет блока или `n=1` —
  прежняя одиночная сессия `plan` (step id, артефакты, стоимость бит-в-бит).
- `select` — только `"rubric"`; при отсутствии = `"rubric"`. При `n>1`
  значения `"off"`/`"synthesis"`/`"human"` и любое неизвестное — ошибка
  конфига до сессии, а не молчаливое выключение. При `n=1` значение `select`
  принимается (`"off"` допустим) и на поведение не влияет.
- `0`/`6`/дробное/строка в `n`, неизвестный ключ внутри `fanout.plan` —
  `invalid_input` до любой сессии. Никаких CLI-флагов для B нет.

### Кандидаты и акценты

Ровно N сессий роли `planner` с `stackPermissions("planner")` (read-only),
одна и та же модель на всех, одна волна. Промпт кандидата 0 байт-в-байт равен
одиночному; кандидаты 1–4 получают одной строкой детерминированный акцент по
индексу: 1 — минимальность и откат, 2 — проверяемость, 3 — риски и
деградация, 4 — декомпозиция. Схема ответа — существующая `StackPlan`;
проигравшие планы в workdir не попадают, никто из кандидатов не пишет файлы
проекта и `run.json`.

### Судья-rubric, выбор и tie-break

Судья — отдельная сессия существующей роли `reviewer` (read-only, новых
агентов нет). Он получает SPEC и валидных кандидатов и возвращает строгий
JSON: top-level ключ только `scores`; каждая запись — ровно
`{index, specCoverage, atomicity, verifiability, riskAndRollback, comment}`
(поле `total` запрещено — сумму считает код); каждый балл — целое `0..5`
по шкале 5 отлично … 0 непригодно; `comment` — непустая одна строка ≤500.
Критерии: `specCoverage` (покрытие приёмки SPEC и non-goals), `atomicity`
(атомарность карточек и обоснованность `dependsOn`), `verifiability`
(конкретные независимые `checks`), `riskAndRollback` (`degradation`/
`rollback`). Любая лишняя/недостающая запись, ключ или проза вокруг объекта —
фаза `failed`, план не пишется, подстановки победителя нет.

Победитель — чистая функция кода от сохранённых баллов: максимум `total`
(сумма четырёх критериев), при равенстве — меньший `index`
(`tieBreak: unique|lowest-index`). Порядок завершения сессий на выбор не
влияет; воспроизводимость судьи-модели не обещается. Порога «все плохие»
нет: лучший валидный кандидат идёт дальше в обычную `plan_review`.

### Невалидные кандидаты, бюджет, артефакты и наблюдаемость

Валидность = успешный `parseStackPlan` (включая «>8 карточек» как обычный
невалидный кандидат) плюс `assertMechanicalScope`: кандидат с `kind: mechanical`
без `files` невалиден и не может стать победителем (scope-проверка стоит до
`valid=true`, в т.ч. при reparse слота на resume). При ≥1 валидном невалидные и
упавшие исключаются с записью причины; при 0 валидных (all-invalid) фаза `failed`
без rework — отдельного rework у fan-out на этом пути нет, `PLAN.md` не тронут.
`assertMechanicalAgents` применяется к победителю перед записью; его ошибка —
`failed`, а не молчаливый перевыбор. После выбора runner пишет ровно один
`PLAN.md`/`plan.json` победителя (hash в checkpoint = hash победителя) и
фаза переходит в `plan_review`.

До первой сессии волны preflight проверяются модели кандидатов **и** судьи;
unknown-цена при `--max-cost` — отказ до любой сессии фазы. Per-agent бюджет
и `--max-cost` проверяются до и после каждой сессии; `maxSteps` должен
покрывать ещё не завершённых кандидатов. Утверждённый SPEC сверяется по
SHA-256 до судьи и перед записью; расхождение — `failed`. Стоимость каждого
кандидата и судьи — отдельная; unknown не отображается как `$0`.

Артефакты: `plan-candidate-<idx>.json` (при повторе —
`plan-candidate-<idx>-attempt-<N>.json`) и `plan-fanout.json`/`.md` (idx,
акцент, валидность/причина, модель, sessionID, стоимость, баллы, судья,
победитель, tie-break, hash SPEC). В `run.md` — блок `## Plan fan-out`.
Progress: события `plan-fanout-*`. Live/paid прогоны не критерий приёмки:
доказательство — fake-executor тесты.

### Resume и mixed-mode режима B

Манифест `state.stack.planFanout` (`planned|running|judging|selected`,
`judge` всегда есть при `judging|selected`) и счётчик
`planFanoutGeneration` — источник истины на resume; писатель `run.json` один
(`runStack`), все коммиты — через `persistRunState`.

- Успешные слоты кандидатов (валидные и невалидные — ответ уже оплачен) не
  повторяются никогда; источник истины — перепарсинг `slot.text`, а не память.
- Pending/in-flight/missing слоты добираются всегда; `failed`/`interrupted`
  повторяются только при 0 валидных кандидатов на входе в волну. При ≥1
  валидном упавшие не блокируют выбор и не оплачиваются повторно.
- Из `judging` кандидаты не запускаются: повторяется только судья
  (`attempt+1`) при failed/in-flight судейском слоте; если судейский слот уже
  `succeeded`, а `scores` ещё нет, текст перепарсивается без новой сессии
  (валиден → `selected` с тем же победителем; невалиден → слот failed +
  `failed` без сессии). Сохранённые `scores` ⇒ новая судейская сессия запрещена.
- Смена `n`/`select` при активном манифесте — `invalid_input` до сессии;
  legacy-слот `plan` + `n>1` на initial-входе — `invalid_input`. Закрытые
  слоты `plan-g<gen>-*` с `gen ≤ lastPlanFanout.generation` — evidence, не
  orphan C17 (см. инвариант C19).
- Исключение из A-P11: `n=1 после завершённой волны` допустим — план уже
  обычный `PLAN.md`/`plan.json`, aggregate режима A переиспользовать нечего.

## Режим C1 — adapter план → доска

Режим C1 — не фаза stack и не параллельный запуск сессий: adapter превращает
готовый план (`plan.json`) в набор `flow=session` задач существующей команды,
чтобы `--team-run` потом исполнил их обычным командным путём. Adapter не
создаёт команду и не запускает сессий: команда обязана существовать
(`--team-add` заранее) и быть активной, а сессий, модели и расхода у самого
adapter нет. «Live не критерий»: приёмка C1 — fake-executor тесты и состояние
доски/mapping, а не живой прогон.

Config (opt-in, без CLI-флагов режима):

```json
{ "fanout": { "implement": { "mode": "C1", "maxParallel": 3 } } }
```

- `mode` — `"off"` (по умолчанию) или `"C1"`; любое другое значение —
  `invalid_input` до работы. Без `"C1"` команда `--board-from-plan` отказывает
  (`adapter is disabled; set fanout.implement.mode="C1"`).
- `maxParallel` — целое `1..8`, по умолчанию `3`. Это снимок намерения в
  mapping; фактический пул исполнения задаёт `--team-parallel` у `--team-run`,
  config его не перекрывает.

Команда:

```bash
deus --board-from-plan <plan.json> --team-name <name>
```

`--team-name` обязателен. Команда берёт project lock: при живом владельце —
`run_busy`, как у остальных прогонов проекта.

Exemption C1: `--board-from-plan` — легаси-вход; enforcement «mechanical ⇒
`files`» к внешнему плану не применяется (валидность — прежний
`validateStackPlan`), а его `files` используются только для раскладки доски
(serial-рёбра), не для scope-сверки.

Набор и зависимости:

- одна карточка плана → одна задача `flow=session` с маркером
  `[fanout-c1 card=<cardId> plan=<planHash16> kind=<kind> layer=<n>]` первой
  строкой цели; title/goal несут What/How/Checks/Files/Kind и зависимости.
- зависимости задачи = планные `dependsOn` плюс serial-рёбра по умолчанию:
  для каждой пары карточек без планного пути зависимости, чьи `files[]`
  пересекаются ИЛИ не объявлены хотя бы у одной из пары, поздняя (в порядке
  плана) зависит от ранней. Правило полное, включая кросс-слоевые пары: слой
  не отменяет serial-ребро, если файлы пересекаются и планного пути нет. Нет
  декларации `files[]` хотя бы у одной карточки — непересечение не доказано:
  `filesOverlap(undefined, …) = true` (безопасное направление,
  SPEC §4.2), поэтому serial-ребро строится. Параллель без планного пути
  возможна только при объявленных `files[]` у обеих карточек и непересекающихся
  списках; молчаливой параллели без деклараций нет.
- `planHash` — SHA-256 точных байтов файла плана (pinned hash); повторный
  запуск с тем же hash для той же команды отказывается: второй набор не
  создаётся.

Mapping пишется последним, после задач: `.deus/fanout/<teamId>/<planHash>.json`
(имя файла обязано совпадать с `planHash` внутри). Содержимое: `version`,
`team`, `teamId`, `planFile`, `planHash`, `planGoal`, `createdAt`,
`maxParallel` и `tasks[]` — по каждой задаче `cardId`, `taskId`, `title`,
`kind`, `files` (если объявлены), `layer`, `dependsOn`, `serialDependsOn`.

Состояния набора и приоритет проверки (сверху вниз):

1. `created` — mapping этого hash уже есть: отказ, второй набор запрещён.
2. `stale-live` — у чужого набора (другой hash: mapping или marker-группа)
   есть живая задача: отказ до создания; живые задачи надо отменить
   (lead/cancel).
3. `recover` — свои marker-задачи этого hash все `backlog`/`cancelled`, а
   чужого `done` нет: старые `backlog`-маркеры отменяются, набор создаётся
   заново под тем же hash. Чужой `done` здесь старше recovery и даёт
   `stale-terminal`, а не восстановление.
4. `stale-partial` — свои marker-задачи не все `backlog`/`cancelled`: при
   `done` среди них — `stale_set`, иначе отказ с требованием отменить их и
   повторить.
5. `stale-terminal` — чужие наборы терминальны, но содержат `done`: отказ
   `stale_set`; отменить `done` нельзя, поэтому hash запирается (remedy —
   новая команда, см. [board.md](board.md)).
6. `superseded`/`absent` — чужие наборы все `cancelled` или наборов нет:
   создаётся новый.

При ошибке создания adapter отменяет созданное им в этом запуске и не
оставляет mapping без задач: в норме после ошибки — 0 живых задач этого
запуска, кроме неотменённого остатка (если отменить не удалось, задача
остаётся видимой на доске, а не исчезает молча).

Crash-окно: project lock закрывает живое окно; после crash partial-набор
ловит guard `--team-run` (`partial_set`) до claim; recovery — повторный
adapter; lock guard не заменяет.

## A: `n=1` и ограничения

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

Не поддерживаются: шарды C2,
aggregate post-merge gate, `card-stack` mini-stack и V1. Live/paid прогоны в
приёмке не используются; доказательство — unit/integration с fake executor.
Инварианты режимов: B — C19, C1 — C20 в [invariants/fanout.md](../../../invariants/fanout.md).


---

К обзору V2: [../README.md](../README.md). Карта документов: [INDEX.md](../../../INDEX.md).
