# PLAN: fan-out режим B — best-of-N план (`planning` ×N + судья-рубрика)

> Task: 2026-12-11-fanout-modeB
> Status: **active** (2026-12-11)
> Источник требований: [SPEC.md](SPEC.md) (`Status: active — confirmed, 2026-12-11`;
> решения Q1–Q7 приняты). Дизайн: [DESIGN-FANOUT.md](DESIGN-FANOUT.md) §6, §9, §13.2,
> §13.5, §14. Образец механики и границ: режим A — `invariants/fanout.md` (C17),
> `src/v2/fanout.ts`, `runFanoutPhase` в `src/v2/stack.ts`.
> Канон: [src/v2/docs/fanout.md](src/v2/docs/fanout.md), [SYSTEM_INVARIANTS.md](SYSTEM_INVARIANTS.md),
> [AGENTS.md](AGENTS.md).
> Базовая линия: HEAD `94e051e`; рабочий `PLAN.md` в корне отсутствует.
> Scope: только режим B в `runStack` (`src/v2/stack.ts`) и его чистые части.
> Режим C1 (adapter «план → доска»), режим C2 (шарды), handoff stack→team,
> режим A (переоткрытие C17), `card-stack.ts`, `team.ts`, `swarm.ts`, V1,
> новые агенты/права/зависимости/CLI-флаги и новый тип плана — **не входят**
> (SPEC §5).
> Все проверки — unit/integration с fake executor. Live/paid прогоны не
> запускаются, не заявляются как evidence и не являются критерием приёмки
> (`РЕШЕНИЕ (Q6)`).

## 1. Design brief

### 1.1. Состояние: `off / single / wave+judge`

Режим не задаётся набором флагов. Единственный вход — `deus.json.fanout.plan`;
эффективное решение `runStack` вычисляет один раз на вход в `planning`:

```text
n = options.fanout?.plan?.n ?? 1

singlePath =
     n <= 1
  || (planRework ?? 0) >= 1          // возврат из plan_review (Q7)
  || reworkFeedback !== undefined    // переделка уже идёт
  || planLimitRework === true        // лимитная переделка одиночного пути

если manifest уже есть  → wave+judge (resume), n/select обязаны совпасть с конфигом
иначе если singlePath   → существующий одиночный plannerStep (код не меняется)
иначе (n > 1, initial)  → новая волна B
```

Почему так: Q7 запрещает волну на переделке; `planLimitRework` живёт только в
одиночном пути (SPEC §4.5); манифест существует только у волны. Приоритет
«манифест важнее конфига» повторяет C17: манифест авторитетен, смена конфига —
`invalid_input` до сессии.

**Манифест волны** (`state.stack.planFanout`): `status ∈ planned | running |
judging | selected`. `scores`/`winner` неизменяемы после записи.

Поле `judge {stepId, model, attempt, sessionID, cost, costKnown}` существует
**всегда**, когда status `judging` или `selected`: оно пишется тем же коммитом,
что и вход в `judging` (частичная запись `sessionID=""`, `cost=0`,
`costKnown=false`, `attempt=1`), и обновляется при завершении каждой судейской
попытки. Истина о конкретной попытке — её слот `plan-g<gen>-judge` в
`state.steps`; `judge` — учёт для assert/resume. Так `judging` никогда не
существует без `judge` (закрывает главную дыру ревью B-resume).

Счётчик `planFanoutGeneration` поднимается **в том же коммите, что и создание
манифеста** (`generation = (planFanoutGeneration ?? 0) + 1`, затем
`planFanoutGeneration = generation` — как `fanoutGeneration` в A,
`stack.ts:1641`) и больше не меняется. Инвариант: манифест есть ⇒
`manifest.generation === planFanoutGeneration`; манифеста нет ⇒ любой слот
`plan-g<gen>-*` допустим только при
`gen <= max(lastPlanFanout.generation)`, иначе `invalid_checkpoint`. Потерянный
манифест активной волны не проходит orphan-проверку как «evidence» и не даёт
создать поколение gen+1 поверх оплаченной волны.

| Состояние | Событие | Дальше |
|---|---|---|
| нет манифеста | initial-вход в `planning`, `n>1`, нет legacy-слота `plan` | `planned`: pending-слоты кандидатов, `counter=gen`, 0 сессий |
| `planned` | старт/resume | `running` (persist до первой сессии волны) |
| `running` | resume: есть pending/in-flight/missing **или** (валидных 0 и есть failed/interrupted) | волна: pending/in-flight/missing всегда; failed/interrupted — только при 0 валидных; при ≥1 валидном упавшие не запускаются |
| `running` | все кандидаты terminal, валидных ≥1 | `judging` |
| `running` | все terminal, валидных 0 | фаза `failed`; манифест остаётся `running`; resume повторяет только failed/interrupted |
| `judging` | судейский JSON валиден | `selected`: scores, winner, tie-break |
| `judging` | судья failed / JSON невалиден | фаза `failed`; манифест остаётся `judging`, `judge` записан |
| `judging` | resume: слот судьи succeeded, `scores` нет | reparse `slot.text`: валиден → `selected` без сессии; невалиден → слот failed + `failed` без сессии |
| `judging` | resume: слот судьи failed/in-flight | повторяется только судья (`attempt+1`) |
| `selected` | план записан | `plan_review`; манифест очищен, сводка в `lastPlanFanout` |
| `selected` | SPEC-hash/`assertMechanicalAgents` не прошли | фаза `failed`; манифест остаётся `selected` |

**Семантика повтора кандидатов (одна, SPEC §4.5/§4.6/§7/§8.4):** на resume
внутри того же входа (а) pending/in-flight/missing слоты запускаются всегда —
это незавершённая волна; (б) failed/interrupted слоты повторяются **только
если валидных кандидатов 0**; при ≥1 валидном упавшие не блокируют выбор и не
оплачиваются повторно; (в) succeeded-слоты (валидные и невалидные — ответ уже
оплачен) не повторяются никогда; (г) из `judging` кандидаты не запускаются
вообще — только судья или reparse его текста. Это же правило — в таблице выше,
в C3/C4 и в тестах; альтернативная трактовка «повторять все не-succeeded»
противоречит SPEC §4.6/§8.4 (из `judging` перезапускается только судья).

Правило (б) действует и **посреди** волны: «валидных 0» берётся снимком на
входе в волну (C3 п.2), поэтому при ≥1 валидном failed-слот не запускается и
тогда, когда часть pending ещё не завершена. Это решение плана, а не
противоречие SPEC: §8.4 описывает терминальную волну, а §4.6 («повторяются
только `failed`/`interrupted`») задаёт верхнюю границу повторов, не требуя
догонять упавших посреди волны.

Запрещённые состояния (проверяются `assertPlanFanout*`, карточка C4):

- `selected` без `scores`/`winner`; `judging|selected` без `judge`;
- `scores` содержит индекс вне валидных done-узлов; победитель не парсится
  `parseStackPlan` в валидный план;
- план записан не из `winner` или `PLAN.md`-hash ≠ hash победителя;
- два поколения кандидатов с одним `stepId`; `manifest.generation ≠
  planFanoutGeneration`;
- судейская сессия на resume при сохранённых `scores`;
- манифест B при `planRework ≥ 1`/`planLimitRework`/`reworkFeedback` или на
  фазе вне `planning`;
- `n=1`-путь, создающий `planFanout`;
- `planLimitRework`, выставленный волной.

**Сводка** `lastPlanFanout` (одна на run, пишется при успешной записи плана):
`generation`, `n`, `specHash`, `nodes[{index, accent, valid, invalidReason?,
total?, cost, costKnown, model, sessionID}]`, `scores`, `winner`, `tieBreak`.
`accent` в сводке нужен, чтобы C5 рендерил таблицу после очистки манифеста без
угадывания. Сводка нужна только для `run.md`/наблюдаемости; источник истины
после `plan_review` — обычный `PLAN.md`/`plan.json` и `state.plan`.

### 1.2. Инварианты и где проверяются

| # | Инвариант | Где проверяется |
|---|---|---|
| 1 | `n=1`/нет блока — бит-в-бит прежний `plan`-путь: step id `plan`, артефакты, `planLimitRework`, стоимость; манифеста нет | C1 (config), C3 (dispatch + тест равенства промпта), существующие `stack.test.ts`/`cli-stack.test.ts`/`card-stack.test.ts` |
| 2 | `n>1` на initial-входе ⇒ ровно N сессий `planner`, одна модель, акценты по idx, `stackPermissions("planner")`; никто не пишет файлы проекта и `run.json` | C3 (fake executor: id сессий, промпты, permissions) |
| 3 | Runner пишет только план победителя; hash `PLAN.md` = hash победителя; проигравшие планы не в workdir | C3 |
| 4 | Выбор — чистая функция кода от сохранённых баллов; при равных баллах меньший idx; порядок завершения сессий не влияет | C2 (unit), C6 (перестановка завершения на волне) |
| 5 | Сломанный кандидат исключается при ≥1 валидном; 0 валидных → `failed`, `PLAN.md` не тронут; `planLimitRework` при `n>1` не выставляется | C3 («continues selection when one candidate session fails…», «fails the phase when every candidate is invalid without touching PLAN.md») |
| 6 | `run.json` — один писатель (`runStack`), все коммиты волны/судьи идут через `persistRunState` | C3 (валидный JSON после каждого коммита), C4 (resume) |
| 7 | Preflight **всех** платных сессий фазы до первой; per-agent budget/`--max-cost` до и после каждой сессии; unknown-цена fail-closed (включая судью) | C3 («aborts before any session when the planner price is unknown under --max-cost», «aborts before any session when the judge price is unknown under --max-cost», «rejects a wave when maxSteps leaves fewer sessions than runnable», «fails the phase when the judge session cost is unknown under --max-cost») |
| 8 | SPEC SHA-256 guard до судьи и перед записью; расхождение → `failed` | C3, C6 (правка SPEC во время волны) |
| 9 | Resume: success не повторяются; failed повторяются только при 0 валидных; pending/in-flight добираются; из `judging` — только судья/reparse; победитель пересчитывается и обязан совпасть | C4 |
| 10 | Счётчики не умножаются: `planRework` 0/1 как сейчас; переделка после `plan_review` — один планер без волны/судьи | C3/C4 |
| 11 | Режим A не ломается: его orphan/unexpected-slot проверки не считают `plan-g*` своими (префикс фазы/карты + generation-тег текущего манифеста) | C4 (scoping + co-existence тест) |
| 12 | Артефакты: per-candidate evidence + запись выбора; секретов нет; unknown cost ≠ `$0` | C3 (содержимое `plan-candidate-*.json`/`plan-fanout.json`), C5 (рендер) |
| 13 | `planFanoutGeneration` поднимается при создании манифеста; манифест есть ⇒ `gen == counter`; без манифеста `plan-g*` — evidence только при `gen <= lastPlanFanout.generation` | C3 (создание), C4 (assert + тест generation) |
| 14 | Судейский чекпоинт: `judge` есть при `judging|selected`; успешный слот без `scores` не оплачивается повторно (reparse); невалидный текст фиксируется failed | C3 (таблица судейского коммита), C4 (resume-тесты судьи) |

### 1.3. Границы модулей

| Модуль | Что с ним происходит | Писатель состояния |
|---|---|---|
| `src/v2/config.ts` | `FanoutPlanSettings`, разбор `fanout.plan`, строгая валидация | — |
| `src/v2/plan-fanout.ts` (**новый**) | акценты, промпты кандидата/судьи, строгая схема баллов, чистая функция выбора, типы манифеста/сводки, `assertPlanFanout*`, progress/`run.md` render | — (чистый модуль, без I/O) |
| `src/v2/stack.ts` | dispatch в `planning`, волна кандидатов, судейская сессия, запись победителя, поля `StackCore`, `assertStackState`, `StackProgress`, scoping A-проверок | `runStack` (единственный `run.json`) |
| `src/v2/pipeline.ts` | только добавка рендера `## Plan fan-out` в `writeRunSummary` (render-only) | `persistRunState` |
| `src/v2/cli.ts` | печать новых progress-событий | — |
| `src/__tests__/v2/*` | новые тесты; существующие ожидания не меняются, кроме точечной правки одного теста в `config.test.ts` (см. C1) | — |
| Документация | `src/v2/docs/fanout.md`, `src/v2/docs/config.md`, `src/v2/docs/files.md`, `src/v2/README.md`, `invariants/fanout.md`, `SYSTEM_INVARIANTS.md`, `INDEX.md` | — |

Не трогаем: `src/v2/fanout.ts` (чистая часть A; assertions A живут в `stack.ts`
и правятся там), `stack-plan.ts`, `roles.ts`, `verdict.ts`, `pricing.ts`,
`registry.ts`, `stack-card.ts`, `card-stack.ts`, `team.ts`, `swarm.ts`,
`.opencode/agents/*`, V1.

**Почему `pipeline.ts` разрешён.** SPEC §4.7 требует `run.md` с кандидатами и
победителем. `run.md` пишет только `writeRunSummary`; альтернатива — второй
писатель, что нарушает инвариант 6. Правка ограничена рендером уже
валидированного `planFanout`/`lastPlanFanout`, исполнение pipeline не меняется
(прецедент — P7 режима A).

### 1.4. Решения PLAN (там, где SPEC оставляет выбор)

| # | Решение | Почему |
|---|---|---|
| P1 | `FanoutSettings.plan?: FanoutPlanSettings` — **опционально**; отсутствие = off. `fanout: {}` не меняет резолв `review`/`verify` | сохраняет существующий `deepEqual` в `config.test.ts` и бит-совместимость резолва; «нет блока» и `n=1` семантически равны |
| P2 | Типы/функции B — в новом `src/v2/plan-fanout.ts`; модуль не импортирует `stack.ts`; `FanoutCheckpointError` переиспользуется из `fanout.ts` | нет цикла; не смешиваем `FanoutManifest` режима A (другая семантика и routing) с планом |
| P3 | Манифест — отдельное поле `state.stack.planFanout` (не `fanout`); счётчик `planFanoutGeneration`; сводка `lastPlanFanout` | `fanout` уже занят и валидируется как `plan_review|verifying`; смешение сломало бы C17 |
| P4 | Step ids: кандидат `plan-g<gen>-node-<idx>`, судья `plan-g<gen>-judge`; legacy-слот остаётся `plan` | нет коллизии с одиночным путём; generation отличает поколения; `plan-g…` не совпадает с A-паттернами после scoping |
| P5 | Рубрика: 4 критерия по целым `0..5`, total = сумма (считает код); JSON строгий: top-level ключ только `scores`, запись — ровно `{index, specCoverage, atomicity, verifiability, riskAndRollback, comment}`, без `total` | баллы — данные, решение — код; лишнее поле = fail-closed |
| P6 | Tie-break: максимум total, при равенстве меньший `index`; `tieBreak ∈ unique|lowest-index` пишется в манифест | SPEC §4.3; чистая функция от сохранённых баллов |
| P7 | Mixed-mode (аналоги P10/P11 режима A): (а) legacy-слот `plan` + `n>1` на initial-входе → `invalid_input`; (б) активный манифест + смена `n`/`select` → `invalid_input`; (в) closed-слоты `plan-g*` с `gen ≤ lastPlanFanout.generation` — evidence, не orphan; (г) `n=1` после завершённой волны допустим (план уже обычный) | §4.6/R4; у B нет aggregate, который можно было бы переиспользовать, поэтому запрет P11 режима A в чистом виде не нужен |
| P8 | Scoping A-проверок в `stack.ts`: unexpected-слот — только слот **с префиксом своей фазы/карты и сохранённым generation-тегом текущего манифеста** (`plan-review-g<gen>-node-`, `verify-<card>-g<gen>-node-`); orphan-regex A — `^(?:plan-review|verify-.+)-g(\d+)-node-` | буквальный «префикс фазы» без `-g<gen>-node-` сделал бы старые verify-слоты прошлых карточек false-positive unexpected |
| P9 | Артефакты: `plan-candidate-<idx>.json` (+`-attempt-<N>` при повторе) + `plan-fanout.json|.md` (фаза/выбор); `run.md` — отдельный блок `## Plan fan-out` | SPEC §4.2/§4.7; crash/повтор не теряет оплаченного кандидата |
| P10 | Судья — существующая роль `reviewer`/`stackPermissions("reviewer")`; step-объект строится с `agent: options.agents.reviewer` (не литерал `"reviewer"`), модель — `modelFor(step)`; preflight перед судейской сессией | SPEC §4.3: новых агентов нет; `resolveStepModel` резолвит по имени агента (`model.ts:108-118`) |
| P11 | В B проверяется только SPEC SHA-256 (до судьи и перед записью), без `stackFingerprint` | SPEC §4.4 требует hash guard; одиночный планер тоже не проверяет fingerprint, а PLAN.md во время волны ещё не существует; лишний fingerprint сделал бы B недоступным вне git |
| P12 | Progress — новые события `plan-fanout-*`; печать и рендер — через `plan-fanout.ts`; payload зафиксирован таблицей в C3 | не расширяем union `fanout-node-*` (там phase `plan_review|verifying` и другой формат) |
| P13 | Pending-маркер B — экспортируемые константы `PLAN_FANOUT_PENDING_ERROR = "plan fanout node pending"` и `PLAN_FANOUT_JUDGE_INFLIGHT_ERROR`; `firstRun` определяется по ним или `node.state === "pending"`, а не по строке A `"fanout node pending"` | иначе скопированная A-проверка (`stack.ts:1900`) даст первой попытке `attempt=2` и двойной derived usage |
| P14 | Судейский коммит — слот-first с reparse: вход в judging (status+judge+in-flight слот) → результат сессии в слот → scores/selected отдельным коммитом; «succeeded без scores» лечится reparse без сессии | закрывает самоинвалидацию `judging` и платный повтор судьи (SPEC §4.6/§8.4) |

Решения пользователя Q1–Q7 закреплены так:

| Q | Решение | Где в плане |
|---|---|---|
| Q1 | судья-`rubric`, победителя считает код; `synthesis`/`human` отклонены | §1.7, C2, C3; C1 отклоняет их в конфиге |
| Q2 | `n ∈ 1..5`, по умолчанию выкл; preflight всех платных сессий | C1, C3 |
| Q3 | порога «все плохие» нет: лучший валидный идёт в `plan_review` | C2 (`selectPlanWinner` без порога), C3 |
| Q4 | одна модель, детерминированные акценты по idx | §1.7, C2, C3 |
| Q5 | сломанный кандидат исключается при ≥1 валидном; иначе `failed`; без `planLimitRework` | C3 |
| Q6 | приёмка только fake-тесты, live не evidence | C6, C8, §4 |
| Q7 | волна только на initial planning; переделка — один планер | §1.1, C3, C4 |

### 1.5. Альтернативы, отклонённые в этой задаче

| Альтернатива | Почему отклонена |
|---|---|
| `synthesis` (модель собирает новый план) | SPEC Q1/§4.3: склейку сложно валидировать; выбран `rubric` |
| `human` (exit 2 + выбор человеком) | SPEC Q1: останавливает прогон; отклонён |
| Волна на каждый вход в `planning` (включая переделку) | SPEC Q7: переделки дешевле одним планером |
| Разные модели на idx | SPEC Q4: новая настройка моделей и непредсказуемые цены; вместо этого акценты |
| Одинаковый промпт N раз | SPEC Q4: при низкой случайности модели волна тратится на дубли |
| Писать всех кандидатов в workdir | SPEC §6/§10: размывает источник истины; пишется только победитель |
| Судья сам называет победителя | SPEC Q1/§4.3: решение должно быть детерминированной функцией кода от баллов |
| Порог «все плохие» | SPEC Q3: downstream `plan_review` уже фильтр |
| Расширить `FanoutManifest`/`fanout.ts` режима A | Другая семантика (verdict vs plan), другой routing; риск регрессии C17 |
| Писать план в `planning` до судьи | Нарушает «ровно один победитель» и resume-контракт §4.6 |
| `stackFingerprint` для B | SPEC не требует; одиночный планер его не использует; сломало бы не-git workdir |

### 1.6. Бюджет сложности

- Один новый модуль (`plan-fanout.ts`) и один адаптер (`runPlanFanout` в
  `stack.ts`). Второй слой абстракции «phase runner» не вводим: `executeStackStep`
  и `runFanoutPhase` не рефакторим.
- Никаких новых зависимостей, агентов, permission-правил, CLI-флагов,
  `select`-механизмов кроме `rubric`.
- Судья без цикла ретраев: невалидный JSON = `failed` (fail-closed), не «попробуй
  ещё раз»; повтор возможен только через resume после `failed` (S5), и на
  resume из `judging` повторяется только судья (кандидаты — по правилу §1.1);
  reparse уже оплаченного судейского текста ретраем не является.
- Кандидаты — взаимозаменяемые read-only сессии; никакого merge/synthesis.
- `n` не смешивается с team-`maxParallel`; cap `1..5` остаётся в config.
- Никакой миграции checkpoint: новые поля опциональны, старые resume читаются.

### 1.7. Рубрика судьи и акценты (уровень PLAN)

**Критерии** (`PlanJudgeScore`, каждое — целое `0..5`; `total` код считает сам):

| Поле | Что оценивает | 5 | 3 | 0 |
|---|---|---|---|---|
| `specCoverage` | все блоки приёмки SPEC §8 отображены; non-goals не нарушены | полное покрытие + non-goals | основной путь, edge-критерии провисают | ядро SPEC не покрыто |
| `atomicity` | карточка = одна сессия implementer'а; mechanical 1–3 файла; exploratory — одна неопределённость; `dependsOn` ацикличен и обоснован | всё атомарно и обосновано | есть 1–2 крупные/искусственно дробные карточки | карточки неисполнимы/зависимости цикличны |
| `verifiability` | `checks` конкретны, запускаемы, независимы, с ожидаемым результатом | каждая карточка проверяема отдельно | часть проверок общая/неконкретная | проверок нет или они декларативны |
| `riskAndRollback` | `degradation` и `rollback` конкретны для каждой карточки | провал/откат продуманы | общие формулировки | откат/деградация фиктивны |

Шкала в промпте: 5 — отлично, 4 — хорошо с мелкими пробелами, 3 — приемлемо с
видимыми пробелами, 2 — слабо, 1 — крупные пробелы, 0 — непригодно. Судья
обязан оценить каждого валидного кандидата ровно один раз; кандидатов не
добавляет и не пропускает.

**Строгий JSON судьи** (fence допускается, как в `parseStackPlan`):

```json
{"scores":[{"index":0,"specCoverage":4,"atomicity":4,"verifiability":3,"riskAndRollback":4,"comment":"..."}]}
```

Валидация (fail-closed): ровно один объект; top-level ключ только `scores`;
запись — ровно `{index, specCoverage, atomicity, verifiability,
riskAndRollback, comment}` (любой другой ключ, включая `total`, — ошибка); на
каждого валидного кандидата ровно одна запись; `index` уникален и входит в
набор валидных; все четыре балла — целые `0..5`; `comment` — непустая одна
строка `≤500` символов; любые лишние/недостающие записи или ключи — ошибка →
фаза `failed` (S5). Fence снимается общим `stripJsonFence` (`verdict.ts:48-52`),
своя копия не пишется. `total = specCoverage + atomicity + verifiability +
riskAndRollback` (в JSON его быть не должно).

**Акценты** (`PLAN_FANOUT_ACCENTS`, длина 5; idx 0 — пустая строка, промпт
байт-в-байт как одиночный):

1. idx 0 — `""` (сбалансированный, без дополнительного акцента);
2. idx 1 — «Акцент: минимальность и откат. Предпочитай меньшие карточки; для каждой карточки явно продумай откат.»
3. idx 2 — «Акцент: проверяемость. Сделай checks максимально конкретными; каждая карточка должна проверяться независимо от остальных.»
4. idx 3 — «Акцент: риски и деградация. Для каждой карточки явно опиши поведение при частичном провале и fallback-пути.»
5. idx 4 — «Акцент: декомпозиция. Одна неопределённость на exploratory-карточку; зависимости минимальны и обоснованы.»

Акцент добавляется в промпт **одной строкой** (`Акцент кандидата: <текст>`)
перед `## Формат ответа` через необязательный параметр
`buildStackPlannerPrompt`; схема ответа, правила фазы и объём работ не
меняются. Строки выше — литералы (без обрамляющих «»), их копировать дословно.

## 2. Порядок работ и зависимости

```text
C1 config ──┐
            ├──► C3 wave+judge+write ──► C4 checkpoint/resume ──► C5 observability
C2 pure ────┘                                    │                      │
                                                 └──► C6 DoD fixture ◄──┘
                                                              │
                                                              ▼
                                                    C7 docs ──► C8 final gate
```

- Зависимости ацикличны; карточки выполняются **строго последовательно**, без
  параллельных писателей в дереве.
- Каждая карточка заканчивается зелёным деревом: `npm run typecheck` +
  релевантные тесты. C3 не оставляет «полуволю» без выбора: волна, судья и
  запись победителя — одна карточка.
- C5 может быть выполнена после C3; порядок C5 → C6 фиксирован, чтобы DoD-фикстура
  проверяла уже финальный рендер.
- Точки коммита — **только по команде пользователя**. Рекомендуемые границы:
  после C1+C2 (чистые unit), после C3 (рабочий сценарий S1), после C4 (resume),
  после C7 (docs), после C8 (финальный gate). План сам коммитов не делает.

## 3. Карточки

### C1. `fanout.plan` — конфиг и строгая валидация

Выполнена: 2026-12-11, проверки green (evidence в ответе оркестратору)

**Type:** mechanical
**Files:** `src/v2/config.ts`, `src/__tests__/v2/config.test.ts`

**Зачем.** SPEC §4.1/S6/§8.1: сейчас `fanout.plan` отклоняется как неизвестная
фаза (`src/v2/config.ts:332-341`, `FANOUT_KEYS`), а без типизированного разбора
ошибка конфига станет ошибкой в середине прогона или тихим no-op. Это точка
входа B.

**Что.**
- `FanoutPlanSettings { n: number; select: "rubric" | "off" }`;
  `FanoutSettings.plan?: FanoutPlanSettings` (P1: поле опционально).
- `fanout.plan` отсутствует → `plan` отсутствует; `fanout: {}` резолвится как
  раньше (`review`/`verify` без изменений, `deepEqual`-тест не переписывается).
- `fanout.plan` присутствует:
  - `n` — целое `1..5`; `0`, `6`, `1.5`, `"2"`, `null` — ошибка
    (`invalid_input` до любой сессии).
  - `select` — `"rubric"` или `"off"`; отсутствие = `"rubric"`.
  - `n>1` + `select="off"` → ошибка; `"synthesis"`, `"human"`, любое иное —
    ошибка всегда (конфиг не должен выглядеть как применённый механизм).
  - неизвестный ключ внутри `fanout.plan` → ошибка.
- `fanout.implement` по-прежнему неизвестная фаза → ошибка.
- `fanout.plan` независим от `fanout.review`/`fanout.verify`; комбинация B+A
  разрешена.

**Как.**
1. Добавить тип рядом с `FanoutPhaseSettings` (`config.ts:17-32`).
2. Написать `parseFanoutPlan(file, value)` по образцу `parseFanoutPhase`
   (`config.ts:271-324`): whitelist ключей → `parseFanoutN` → `select`.
3. В `parseFanout` (`config.ts:326-342`) добавить `plan` в `FANOUT_KEYS` и
   вернуть `...(value.plan !== undefined ? { plan: parseFanoutPlan(...) } : {})`.
4. В `config.test.ts`:
   - обновить существующий тест «rejects unknown fan-out keys and phases»:
     убрать `{ fanout: { plan: { n: 2 } } }` из списка отклоняемых, оставить
     `implement` и неизвестные ключи фаз;
   - новый тест «parses plan fan-out settings and applies defaults»:
     `{ plan: {} }` → `{ n: 1, select: "rubric" }`,
     `{ plan: { n: 3 } }` → `{ n: 3, select: "rubric" }`,
     `{ plan: { n: 1, select: "off" } }` принимается, `fanout: {}` без `plan`;
   - новый тест «rejects invalid plan fan-out n and select»: `n=0/6/1.5/"2"`;
     `select="synthesis"/"human"/"other"`; `n=3, select="off"`; `plan: { foo: 1 }`;
   - существующий тест «leaves fanout undefined when the block is absent»
     остаётся зелёным.

**Зависимости/деградация.** Зависимостей нет. Блок убран → `plan` undefined →
одиночный путь. Ошибка парсинга — fail-closed до любой сессии, код
`invalid_input`, exit 1. Миграции нет.

**Как проверить.**
- `node --import tsx --test src/__tests__/v2/config.test.ts` → все тесты
  проходят, включая новые позитивы/негативы; старый `deepEqual` без `plan`
  не изменён.
- `npm run typecheck` → 0 ошибок.

**Откат.** `git checkout -- src/v2/config.ts src/__tests__/v2/config.test.ts`;
новых файлов нет, состояние прогонов не меняется.

---

### C2. `plan-fanout.ts` — акценты, судейская схема, детерминированный выбор

Выполнена: 2026-12-11, проверки green (evidence в ответе оркестратору)

**Type:** mechanical
**Files:** `src/v2/plan-fanout.ts` (новый), `src/__tests__/v2/plan-fanout.test.ts` (новый)

**Зачем.** SPEC §4.2/§4.3/§8.2: акценты, строгая рубрика и победитель должны
быть чистыми функциями, проверяемыми без executor'а. Сейчас их нет.

**Что.**
- `PLAN_FANOUT_ACCENTS: readonly string[]` — ровно 5 строк из §1.7 (idx 0 — `""`).
- `PLAN_FANOUT_PENDING_ERROR = "plan fanout node pending"`,
  `PLAN_FANOUT_JUDGE_INFLIGHT_ERROR = "plan fanout judge in-flight"` — общие
  маркеры для фабрики слотов (C3) и `firstRun` (C3/C4), чтобы не наследовать
  строку A `"fanout node pending"` (P13).
- `formatPlanAccent(index: number): string` — ошибка при `index < 0`, `≥5`,
  нецелом.
- `planAccentBlock(index: number): string` — для idx 0 возвращает `""`
  (промпт кандидата 0 байт-в-байт равен одиночному); для idx>0 возвращает
  ровно одну строку `\n\nАкцент кандидата: <акцент>`.
- `buildPlanJudgePrompt(specMarkdown: string, candidates: readonly { index: number; plan: StackPlan }[]): string` —
  SPEC + каждый кандидат как канонический JSON (`JSON.stringify(plan, null, 2)`);
  критерии/шкала/строгий формат из §1.7; победителя не называет.
- `parsePlanJudgeScores(text: string, validIndices: readonly number[]): PlanJudgeScore[]` —
  strict: fence снимается `stripJsonFence` (`verdict.ts:48-52`), проза вокруг
  объекта — ошибка; ровно один объект; top-level ключ только `scores`; запись —
  ровно `{index, specCoverage, atomicity, verifiability, riskAndRollback,
  comment}` (лишний ключ, в т.ч. `total`, — ошибка); ровно по одной записи на
  каждый валидный `index`; уникальность; целые `0..5`; `comment` одна строка
  `1..500`; ошибка — `Error` (вызывающий превращает её в `failed`); результат
  отсортирован по `index` (канонический вид для checkpoint).
- `selectPlanWinner(scores: readonly PlanJudgeScore[]): { totals: Record<number, number>; winner: number; tieBreak: "unique" | "lowest-index" }` —
  максимум суммы; равенство → меньший `index`; вход не мутируется; результат
  не зависит от порядка массива (внутри сортировка по `index`).
- Типы `PlanJudgeScore`, `PlanFanoutManifest*`, `PlanFanoutSummary` — объявить
  здесь (P2/P3); assertions — в C4. В `PlanFanoutSummary.nodes[]` входит
  `accent` (для рендера после очистки манифеста).
- Модуль без I/O, `crypto`, git, executor; импорты проекта — только тип
  `StackPlan` (`stack-plan.ts`), `stripJsonFence` (`verdict.ts`) и (в C4) класс
  `FanoutCheckpointError` (`fanout.ts`), `parseStackPlan`/`PlanCardLimitError`
  (`stack-plan.ts`).

**Как.**
1. Создать модуль по образцу `src/v2/fanout.ts` (чистые функции) и
   `parseVerdict` (`src/v2/verdict.ts`) для strict-разбора.
2. Тесты в `plan-fanout.test.ts` (имена — для таблицы покрытия §4):
   - «builds plan accents and keeps index 0 empty»: длина/содержимое акцентов,
     idx 0 пустой, границы индекса; `planAccentBlock(0) === ""`; для idx 1..4 —
     ровно одна строка акцента, акцент входит один раз;
   - «builds the judge prompt without naming a winner»: промпт содержит SPEC и
     все переданные индексы, не содержит невалидных, не содержит слова
     `winner`;
   - «parses strict judge scores and rejects malformed payloads»: валидный
     JSON, fence, перестановка записей; негативы — проза, дубль/пропуск/лишний
     `index`, `5.5`, `6`, `-1`, лишний ключ (включая `total`), пустой/
     многострочный `comment`;
   - «selects the highest total with lowest-index tie-break»: уникальный
     максимум; равенство → меньший idx; перемешанный вход → те же
     `totals`/`winner`; все нули → побеждает idx 0; пустой вход — ошибка.

**Зависимости/деградация.** Зависимостей нет (C1 не нужен: модуль не читает
`deus.json`). До C3 модуль не вызывается — runtime-эффекта нет. Ошибка
парсера/выбора на проде превращается в `failed` судейской фазы (C3), а не в
тихую подстановку.

**Как проверить.**
- `node --import tsx --test src/__tests__/v2/plan-fanout.test.ts` → все новые
  тесты проходят.
- `npm run typecheck` → 0 ошибок.

**Откат.** `rm -f src/v2/plan-fanout.ts src/__tests__/v2/plan-fanout.test.ts`
(файлы untracked до коммита).

---

### C3. `stack-plan-fanout` — волна кандидатов, судья и запись победителя

Выполнена: 2026-12-11, проверки green (evidence в ответе оркестратору)

**Type:** exploratory
**Где:** `src/v2/stack.ts` (dispatch в `planning`, `runPlanFanout`, поля
`StackCore`, `buildStackPlannerPrompt`), `src/__tests__/v2/stack.test.ts`
(интеграционные тесты на `FakeExecutor`).

**Зачем.** SPEC §4.2–§4.5, §8.2–§8.3: нужен рабочий сценарий S1 — N планеров
одной волной, судейская сессия, детерминированный выбор и ровно один
`PLAN.md`/`plan.json`. Это ядро задачи; всё остальное — resume, рендер, доки.

**Что.**
- В `StackCore` добавить опциональные `planFanout?: PlanFanoutManifest`,
  `planFanoutGeneration?: number`, `lastPlanFanout?: PlanFanoutSummary`
  (типы из C2; P3). Старые checkpoint'ы без полей валидны.
- В ветке `state.stack?.phase === "planning"` (`stack.ts:2589-2656`) перед
  существующим `plannerStep` вычислить `singlePath` (§1.1). Если
  `state.stack.planFanout !== undefined` **или** `!singlePath` — вызвать
  `runPlanFanout` (манифест проверяет конфиг сам, C4); иначе оставить
  существующий одиночный код без изменений.
- `buildStackPlannerPrompt` получить необязательный 5-й параметр
  `accentBlock?: string`; при `undefined`/`""` промпт байт-в-байт прежний
  (существующий тест не меняется); при непустом — вставить одну строку перед
  `## Формат ответа`.
- **Источник истины на resume — слот, а не память:** валидный план кандидата и
  список `validCandidates`/`winnerPlan` восстанавливаются пере-парсингом
  `slot.text` succeeded-слотов через `parseStackPlan` (как A берёт verdict из
  слота, `stack.ts:1962-1968`); `plan-candidate-*.json` и манифест — evidence,
  не источник. Пере-парсинг ожидается успешным только для `done && valid === true`;
  `done && valid === false` — легитимно невалидный ответ, он исключается **без**
  reparse и `invalid_checkpoint` не даёт. Непарсящийся valid-слот —
  `invalid_checkpoint`, не «пустой список».
- `runPlanFanout` (по образцу `runFanoutPhase`, `stack.ts:1476-2101`):
  1. **Вход/resume.** Если манифеста нет: проверить отсутствие legacy-слота
     `plan` и orphan `plan-g*` (полная проверка — C4; в C3 достаточно
     legacy-слота → `invalid_input`); `generation = (planFanoutGeneration ?? 0)+1`;
     `hashBefore.spec = readApprovedSpec(state).hash`; в манифест пишутся
     `generation`, `n`, `select:"rubric"`, `nodes` idx `0..n-1` с
     `stepId = plan-g<gen>-node-<idx>`, `accent` по idx, `state:"pending"`,
     и `status:"planned"`; preflight моделей кандидатов **и судьи** (см. п.3);
     pending-слоты (`cost=0, costKnown=true`, `error=PLAN_FANOUT_PENDING_ERROR`,
     `attempt=1`, `sessionID=""`) — фабрика рядом с A-фабрикой, но со своим
     маркером (P13); **одним persist** записать манифест, `planFanoutGeneration
     = generation` и слоты — до первой сессии.
  2. **Волна.** Если `status === "planned"` — отдельным persist поставить
     `running` **до** первого in-flight слота (иначе таблица §1.1 врёт о фазе).
     `runnable` = слоты `pending`/in-flight/missing; `failed`/`interrupted`
     добавляются только если валидных кандидатов 0 (§1.1, SPEC §4.6). Бюджетные
     гейты волны применяются **только при `runnable.length > 0`** (образец —
     `if (runnable.length > 0)` в A, `stack.ts:1857`); пустой runnable
     (терминальная волна → судья/запись) гейты не проверяет и сессий не
     запускает. Внутри: `budget.maxSteps` (`usageOf(agentUsage,
     options.agents.planner).sessions + runnable.length`), `agentBudgetError`
     для planner, run-cap (`isRunCostKnown` + `totalCost < maxCost`).
     `maxSteps` меньше остатка →
     `FanoutInputError("invalid_input")`, ноль сессий (как A,
     `stack.ts:1860-1865`); unknown run-cost под `--max-cost` и
     `agentBudgetError` → `finish("failed")` до сессий (как A,
     `stack.ts:1868-1885`).
     Волна — **параллельная**: `runnable.map` создаёт in-flight слот,
     ставит `node.state="inflight"` и делает `persistRunState` **до**
     `executor.run` каждого узла, затем
     `Promise.all` (образец A, `stack.ts:1897-1996`). На каждого: in-flight слот
     (`costKnown:false`, `priorCost`/`priorCostKnown` как в A,
     `attempt = firstRun ? 1 : slot.attempt+1`, `firstRun` — по
     `PLAN_FANOUT_PENDING_ERROR`/`node.state === "pending"`), `executor.run` с
     step `{id: node.stepId, agent: options.agents.planner, task:
     buildStackPlannerPrompt(task, spec.text, undefined, questions,
     planAccentBlock(idx)), permissions: stackPermissions("planner")}`; после
     ответа — `parseStackPlan` сразу: успех → `valid=true`;
     `PlanCardLimitError`/иная невалидность → `valid=false`, `invalidReason`,
     **слот остаётся succeeded**; сбой сессии → слот failed, `valid=false`,
     повтор на resume по правилу §1.1. Коммит: слот → `node.state="done"` и
     `valid` в том же persist (C4: `valid` существует только у `done`) →
     `recordAgentUsage` → при `state.steps.every(isStepCostKnown)` —
     `state.costKnown = undefined` (снять provisional sticky, как A
     `stack.ts:1981`) → `writeStepArtifact` (suffix `-attempt-N`) →
     `plan-candidate-<idx>.json`
     (idx, accent, сырой текст, `valid`/причина, разобранный план, model,
     sessionID, cost/costKnown, usage, attempt, status; при `attempt>1` —
     `plan-candidate-<idx>-attempt-<N>.json`) → `persistRunState`. После волны:
     `signal.aborted` → `interrupted` (до судьи); при `--max-cost` любой
     unknown terminal-слот → `failed`.
  3. **Preflight.** До первой сессии волны: `preflightCostCap(maxCost,
     [...new Set([...candidateModels, judgeModel])], "plan fan-out")`, где
     candidateModels — `modelFor` по каждому step id (все одна модель),
     judgeModel — `modelFor({id: judgeStepId, agent: options.agents.reviewer,
     task: ""})` (не литерал `"reviewer"`, P10). Модель кандидатов одна и та же;
     разные модели на idx не вводятся. Preflight идёт на создании волны;
     судейская ветка resume полагается на проверки п.4.
  4. **Судья.** Если `manifest.status === "selected"` — сессию не запускать,
     перейти к записи (п.5). Иначе валидных 0 → `finish("failed", причина по
     кандидатам)`, `PLAN.md` не трогать, `planLimitRework` не выставлять.
     Заново прочитать `readApprovedSpec` и сверить hash с `hashBefore.spec`
     (расхождение → `failed`). **Сначала — бесплатные resume-ветки, до любых
     бюджетных гейтов:** если судейский слот succeeded, а `scores` нет, —
     reparse `slot.text` (`parsePlanJudgeScores`): валиден → `selected` с тем
     же победителем и переход к п.5; невалиден → слот failed + `finish("failed")`.
     Обе ветки сессию не запускают и бюджет не расходуют, поэтому работают при
     уже исчерпанных `maxSteps`/`maxCost` (иначе оплаченный судейский текст был
     бы недостижим — SPEC §4.6/§8.4). **Бюджетные гейты — только когда сессия
     судьи реально стартует** (слот failed/in-flight или слота нет) — как
     `executeStackStep` (`stack.ts:1316-1331`): `maxSteps` остаток ≥1 (иначе
     `invalid_input`, ноль сессий), `agentBudgetError(budget,
     usageOf(agentUsage, options.agents.reviewer), …)` → `failed`,
     `!isRunCostKnown(state)` или `priorCostKnown === false` судейского слота
     под `--max-cost` → `failed` до сессии, `totalCost >= maxCost` → `failed`.

     Судейский коммит — **слот-first с reparse** (P14), таблица состояний:

     | Момент | Что пишется одним `persistRunState` |
     |---|---|
     | Вход в `judging` | `status="judging"`; `judge={stepId, model, attempt, sessionID:"", cost:0, costKnown:false}`; судейский слот in-flight (`error=PLAN_FANOUT_JUDGE_INFLIGHT_ERROR`, `costKnown:false`, `priorCost`/`priorCostKnown`); слот **заменяется по индексу**, если уже есть, иначе push — дублей `stepId` нет |
     | Сессия завершилась | слот = result (текст/стоимость/sessionID/`status` от executor, при aborted — `failed`); `recordAgentUsage`; при `state.steps.every(isStepCostKnown)` — `state.costKnown = undefined` (снять provisional sticky, как A `stack.ts:1981`); `judge` = `{...sessionID, cost, costKnown, attempt}`; `writeStepArtifact` (suffix `-attempt-N`) |
     | JSON валиден | `scores = parsePlanJudgeScores(slot.text, validIndices)` (канонически по idx), `{winner, tieBreak} = selectPlanWinner(scores)` (winner ∈ valid по контракту C2), `selectedAt`, `status="selected"`; слот уже succeeded |
     | JSON невалиден | слот `failed` (`error:"judge returned invalid scores: …"`, текст сохранён), status остаётся `judging`, `finish("failed")` |
     | Сбой сессии | слот failed с текстом/ошибкой, status остаётся `judging`, `finish("failed")` |
     | Resume при `judging` | слот succeeded + `scores` нет → reparse `slot.text` **до бюджетных гейтов** (п.4): валиден → `selected` без сессии; невалиден → слот failed + `failed` без сессии; в обоих случаях при `state.steps.every(isStepCostKnown)` — `state.costKnown = undefined` (как A `stack.ts:1981`). Слот failed/in-flight → попытка `attempt+1` (только судья, replace по индексу, `priorCost` сохраняется) |

     Повтор судьи после проигранной попытки считается по образцу A-узлов
     (`stack.ts:1900-1903`): `attempt = (judge.attempt ?? 1)+1`,
     `priorCost = slot.cost + slot.priorCost`, `priorCostKnown =
     isStepCostKnown(slot)`, артефакт `-attempt-N`; тем же коммитом, что и
     in-flight слот, `judge` сбрасывается на `{stepId, model, attempt,
     sessionID:"", cost:0, costKnown:false}` (C4 assert: пустой `sessionID` ⇒
     нулевая unknown-стоимость). После сессии под
     `--max-cost`: `!isStepCostKnown(result)` или `totalCost(result) > maxCost`
     → слот `failed` + `finish("failed")`, `scores` не пишутся (как
     `stack.ts:1367-1375`).
  5. **Запись.** Повторно `readApprovedSpec` (hash guard),
     `assertMechanicalAgents(winnerPlan, agents, modelExplicit)` (ошибка →
     `failed`, без перевыбора), `writePlanFiles(workDir, winnerPlan)`, `state.plan
     = planSteps(...)`, `state.stack = { ...state.stack, phase:"plan_review",
     plan:{path:"PLAN.md", hash} }` (спред обязателен: иначе теряются
     spec/approval/agents/agentUsage/questions), `planFanout: undefined`,
     `planFanoutGeneration = gen` (без изменений), `lastPlanFanout` — сводка по
     §1.1 (`generation`, `n`, `specHash` = `hashBefore.spec`, `nodes` с
     `accent`/`total`/`cost`/`costKnown`, `scores`, `winner`, `tieBreak`);
     `planRework`/`planLimitRework` не менять; `plan-fanout.json|.md`
     (кандидаты, judge, scores, winner, tieBreak, `hashBefore`) +
     `phase-change` + `persistRunState`. Проигравшие планы в workdir не
     пишутся.
- `StackProgress`: добавить `plan-fanout-node-start`, `plan-fanout-node-end`,
  `plan-fanout-judge`, `plan-fanout-selected`; `runPlanFanout` эмитит их ровно
  с payload из таблицы (C5 форматирует эти же поля, не догадываясь):

  | Событие | Поля (точный payload) |
  |---|---|
  | `plan-fanout-node-start` | `type`, `index`, `n`, `accent: string`, `stepId` |
  | `plan-fanout-node-end` | `type`, `index`, `n`, `accent`, `valid: boolean`, `invalidReason?: string`, `result: PlanFanoutProgressResult` |
  | `plan-fanout-judge` | `type`, `result: PlanFanoutProgressResult` |
  | `plan-fanout-selected` | `type`, `winner: number`, `n`, `score: number` (total победителя), `maxScore: 20`, `tieBreak: "unique"\|"lowest-index"` |

  `PlanFanoutProgressResult` — минимальный структурный тип
  `{status:"succeeded"\|"failed"; error?; durationMs; cost?; costEstimated?;
  costKnown?}`; `StepExecution` ему присваивается (образец
  `FanoutProgressResult`, `fanout.ts:635-643`), `stack.ts` не импортируется в
  `plan-fanout.ts`.
- Не менять одиночный путь, `executeStackStep`, `runFanoutPhase`, `fanout.ts`.

**Зависимости/деградация.** Зависит от C1 (валидированный `n`/`select`) и C2
(акценты, судья, выбор). Откат волны при сбое — существующий resume:
оплаченные кандидаты не повторяются, фаза `failed` ничего не пишет в workdir.
Если executor падает на судье — `failed`; план не записан; resume перезапустит
только судью (кандидаты при ≥1 валидном не повторяются, §1.1). Окно «ответ
кандидата/судьи получен, persist не сделан» такое же, как в A: на диске
остаётся in-flight/pending слот, попытка повторяется с `attempt+1` (двойная
оплата окна, но не потеря оплаченного). Если `n>1` включён в не-git
workdir — B работает (fingerprint не требуется, P11). C12/routing `plan_review` не меняются: после записи работает
существующий переход.

**Как проверить.** `node --import tsx --test src/__tests__/v2/stack.test.ts` →
новые тесты (имена совпадают с таблицей покрытия §4):
- «runs exactly n planner sessions with deterministic accents and one model» —
  `n=3`: три `executor.calls` с ids `plan-g1-node-0..2`; промпты различаются
  только акцентом 0/1/2; `input.step.agent` = `options.agents.planner`;
  permissions — read-only; `model` у всех один; никто не пишет
  `run.json`/файлы проекта.
- «writes only the winner plan and its hash» — в workdir ровно один
  `PLAN.md`/`plan.json`, hash = победитель из `planFanout`/`lastPlanFanout`;
  планов проигравших нет.
- «excludes invalid candidates while at least one is valid» — `[валидный, проза,
  9 карточек]` → выбор среди одного валидного; исключённые записаны с
  причинами; `planLimitRework` не выставлен.
- «continues selection when one candidate session fails and others are valid» —
  сессия кандидата 1 падает, 0/2 дают валидные планы: в том же прогоне судья
  получает двух валидных, победитель записан, слот failed сохранён, фаза не
  падает, `planLimitRework` не выставлен (SPEC §8.3/§8.4).
- «fails the phase when every candidate is invalid without touching PLAN.md» —
  status failed, exit 1, старый `PLAN.md` не перезаписан.
- «fails the phase on invalid judge scores» — судейский JSON с пропуском/
  дублем/`6` → failed, план не записан.
- «aborts before any session when the planner price is unknown under --max-cost» — модель планера без цены → `executor.calls.length === 0`.
- «aborts before any session when the judge price is unknown under --max-cost» —
  кандидаты с ценой, судья без цены → `executor.calls.length === 0`.
- «rejects a wave when maxSteps leaves fewer sessions than runnable» —
  `maxSteps` < `runnable.length` → `invalid_input` до первой сессии,
  `executor.calls.length === 0`.
- «fails the phase when the judge session cost is unknown under --max-cost» —
  судья отработал с unknown cost → `failed`, `scores` нет, план не записан.
- «sums candidate and judge cost and keeps unknown distinct from zero» —
  `totalCost` = сумма слотов; unknown не рендерится как `$0`. Тот же прогон
  под `--max-cost` с известными ценами всех сессий проходит happy-path:
  волна → судья → `selected` → план записан → первый шаг `plan_review`
  запускается (sticky `costKnown` снят, гейты на известных ценах не срабатывают).
- «counts paid candidate sessions in agent usage» — после волны
  `state.stack.agentUsage.planner.sessions === n`; resume с лимитом видит эти
  сессии (без `recordAgentUsage` тест красный).
- «writes candidate and phase artifacts with validation reasons and chosen scores» — чтение файлов: `plan-candidate-<idx>.json` содержит idx, accent,
  сырой текст, valid/причину, модель, sessionID, cost/costKnown, attempt;
  `plan-fanout.json` содержит judge, scores, winner, tieBreak, `hashBefore`.
- «routes a changes_requested plan to one single-planner rework» — после
  `plan_review: changes_requested` один `plan`-планер, без `plan-g*`/судьи,
  `planRework=1`; повторный → `blocked`, exit 2.
- «keeps the planner prompt byte-identical without an accent» — `buildStackPlannerPrompt`
  без акцента === с `planAccentBlock(0)`; с непустым блоком акцент стоит перед
  `## Формат ответа` и схема ответа не меняется.
- «keeps strict n=1 behavior when plan fan-out is configured off» — нет
  `planFanout`, step id `plan`, промпт равен прежнему.
- «rebuilds valid candidates and the winner from candidate slots on resume» —
  checkpoint с манифестом `running` и succeeded-слотами кандидатов: один
  `valid=true` (текст только в `slot.text`, JSON-артефакты удалены), один
  succeeded с `valid=false` (легитимно невалидный ответ): resume делает 0
  сессий планера, invalid-слот не парсит и не падает в `invalid_checkpoint`,
  вызывает судью один раз, побеждает тот же кандидат (источник истины —
  reparse слота). Тот же тест с повреждённым valid-слотом (текст не парсится)
  → `invalid_checkpoint`.
- `npm run typecheck` → 0 ошибок; существующие `stack.test.ts`,
  `cli-stack.test.ts`, `card-stack.test.ts` зелёные без правок ожиданий.

**Откат.** `git checkout -- src/v2/stack.ts src/__tests__/v2/stack.test.ts`;
новый модуль C2 остаётся неиспользуемым (или удаляется вместе с C2). Состояние
прогонов: удалить новые run-каталоги, старые checkpoint'ы валидны.

---

### C4. `stack-plan-fanout-resume` — checkpoint, mixed-mode, сосуществование с A

Выполнена: 2026-12-11, проверки green (evidence в ответе оркестратору)

**Type:** exploratory
**Где:** `src/v2/plan-fanout.ts` (assertions), `src/v2/stack.ts`
(`assertStackState`, mixed-mode проверки, resume-ветки), `src/__tests__/v2/stack.test.ts`,
`src/__tests__/v2/fanout.test.ts` (при необходимости — только новые проверки).

**Зачем.** SPEC §4.6/§8.4, риск R4: без явных правил resume может перезапустить
оплаченную волну, принять чужой конфиг или потерять закрытую волну. Дополнительно
B не должен ломать A: orphan-проверки A (`stack.ts:467-507`) сейчас ловят любой
`-g<gen>-node-`, включая `plan-g1-node-0`.

**Что.**
- `assertPlanFanoutManifest(manifest)`:
  - `generation` целое ≥1; `n` целое `2..5`; `select="rubric"`;
  - `nodes` ровно `n`, индексы `0..n-1` без дублей; `stepId` =
    `plan-g<gen>-node-<idx>`; `accent` = `formatPlanAccent(idx)`; state ∈
    `pending|inflight|done`; `valid` — только у `done`;
  - status ∈ `planned|running|judging|selected`; `judge` есть **ровно** при
    `judging|selected` и отсутствует при `planned|running`; при наличии —
    `judge.stepId = plan-g<gen>-judge`, непустой `model`, целый `attempt ≥ 1`,
    а `sessionID === ""` ⇒ `cost === 0 && costKnown === false`;
  - `scores`/`winner`/`tieBreak` есть ровно при `selected`;
  - `scores` каноничны (по возрастанию idx); индексы `scores` ⊆ индексы
    done+valid узлов; `winner` входит в valid; `winner` пересчитывается
    `selectPlanWinner` и обязан совпасть; `tieBreak` совпадает;
  - слот победителя парсится `parseStackPlan` в валидный план (иначе
    `invalid_checkpoint`), при записи плана его hash равен
    `state.stack.plan.hash`;
  - `hashBefore.spec` — SHA-256 hex.
- `assertPlanFanoutGeneration(manifest, counter, summary)`: при манифесте
  `manifest.generation === counter` (counter — неотрицательное целое);
  `summary === undefined || summary.generation === counter`.
- `assertPlanFanoutNodeSlots(manifest, steps)`: все `stepId` манифеста есть в
  `state.steps`; лишних слотов `plan-g<gen>-node-*` нет; ровно один судейский
  слот `plan-g<gen>-judge` при `judging|selected` и ни одного при
  `planned|running`; дублей `stepId` нет.
- `assertNoOrphanPlanFanoutSlots(steps, lastSummary)`: без манифеста любой
  `plan-g<gen>-node-*`/`plan-g<gen>-judge` с `gen > (lastPlanFanout?.generation
  ?? 0)` → `invalid_checkpoint`; `gen ≤` поколения закрытой сводки — evidence
  закрытой волны, допустим. Счётчик сам по себе **не** доказательство: он
  поднят уже при создании активной волны (§1.1).
- `assertPlanFanoutSummary(summary)`: та же форма, что `lastPlanFanout`
  (включая `accent`); winner/tieBreak/scores согласованы.
- `planFanout` допустим **только** на фазе `planning`: манифест на любой другой
  фазе — `invalid_checkpoint` (cleanup атомарен с переходом в `plan_review`,
  легитимного состояния с манифестом вне `planning` нет). `lastPlanFanout`
  (если есть) проходит `assertPlanFanoutSummary` на любой фазе.
- Подключить в `assertStackState` до phase-returns (рядом с A-блоком,
  `stack.ts:391-408`), чтобы повреждённый манифест падал на любой фазе.
- **Scoping A (P8):** `assertFanoutNodeSlots` считает unexpected-слотом только
  слот с префиксом своей фазы/карты **и сохранённым generation-тегом текущего
  манифеста** (`plan-review-g<gen>-node-`, `verify-<card>-g<gen>-node-`, а не
  «любой `-g<gen>-node-`»); `assertNoOrphanFanoutSlots` использует regex с
  префиксом (`^(?:plan-review|verify-.+)-g(\d+)-node-`). `plan-g*` больше не
  считается слотом A; старые verify-слоты прошлых карточек/поколений не
  становятся false-positive unexpected. Существующие A-тесты не меняются.
- **Mixed-mode (P7):**
  - манифест есть: `manifest.n !== n` или `manifest.select !== select` →
    `invalid_input` до сессии; тот же конфиг → та же волна;
  - манифест есть при `planRework ≥ 1`/`reworkFeedback`/`planLimitRework` →
    `invalid_checkpoint` (такого состояния быть не должно);
  - манифеста нет, `n>1`, `planRework === 0`, `planLimitRework !== true`, но в
    `state.steps` есть слот `plan` → `invalid_input` (аналог P10 режима A:
    нельзя включить волну поверх legacy planning-checkpoint);
  - манифеста нет, `n>1`, но `singlePath` (переделка Q7) → одиночный планер
    без ошибки; манифеста не создавать;
  - `n=1` после завершённой волны (phase `plan_review` или переделка) →
    одиночный путь без ошибки (аналог P11 режима A не нужен: aggregate не
    переиспользуется).
- **Resume (одна семантика §1.1):**
  - `running`: запускаются pending/in-flight/missing слоты; failed/interrupted
    — только если валидных 0; succeeded (valid и invalid) не трогаются;
    `attempt+1`, `priorCost/priorCostKnown` сохраняются;
  - `judging`: слот судьи succeeded без `scores` → reparse `slot.text`
    (`parsePlanJudgeScores`): валиден → `selected` без сессии; невалиден →
    слот failed + `failed` без сессии. Слот failed/in-flight → только судья,
    `attempt+1`, replace по индексу, `-attempt-N`, `priorCost` сохраняется;
  - `selected`: никаких сессий, победитель пересчитывается и сверяется,
    план пишется;
  - `failed` после 0 валидных: resume повторяет только failed/interrupted;
    если повтор снова не дал валидных — `failed` без сессий;
  - SPEC hash на resume сверяется до судьи и перед записью (только SHA-256,
    без fingerprint — P11).
- Стоимость: pending — known zero, in-flight — unknown; provisional sticky
  снимается в терминальных коммитах по образцу A (`stack.ts:1981`): после
  узла волны и в любом терминальном коммите судьи (сессия завершилась,
  reparse→`selected`, invalid-text→`failed`) при
  `state.steps.every(isStepCostKnown)` — `state.costKnown = undefined`. Без
  этого `pipeline.ts:196-199` навсегда оставит run-cost unknown после
  in-flight persist и заблокирует бюджет `plan_review`.

**Зависимости/деградация.** Зависит от C3. Все проверки — до первой сессии;
неоднозначный checkpoint не восстанавливается догадкой. Старые run.json без
новых полей читаются. При ошибке — `invalid_checkpoint`/`invalid_input`, exit 1,
деньги не тратятся.

**Как проверить.** `node --import tsx --test src/__tests__/v2/stack.test.ts` →
новые тесты (имена — для таблицы покрытия §4):
- «resumes a wave without repeating succeeded candidates» — волна терминальна:
  кандидат 1 валиден, кандидат 2 failed, краш до судьи; resume вызывает 0
  планеров, одного судью, побеждает тот же кандидат; failed-слот не
  перезапускается (при ≥1 валидном), стоимость succeeded сохранена.
- «retries only pending and in-flight candidates when a valid candidate exists» — resume посреди волны: кандидат 0 succeeded-валиден, кандидат 1
  pending, кандидат 2 failed → запускается только pending (attempt=1) и судья;
  failed не трогается.
- «retries a failed judge session and only the judge» — сессия судьи failed;
  resume: 0 планеров, ровно один вызов судьи с `attempt=2`, один судейский
  слот (не дубль), артефакт `-attempt-2`, `priorCost` сохранён.
- «reparses stored judge text instead of a new judge session» — вручную
  оставить `status="judging"` + succeeded-слот судьи с валидным текстом и без
  `scores`; resume: 0 сессий, `selected` с тем же победителем, план записан.
  Тот же кейс при `--max-cost`/`maxSteps`, исчерпанных ровно судейской сессией
  (`reviewer.sessions == maxSteps` или `totalCost == maxCost`): reparse идёт до
  гейтов, resume по-прежнему 0 сессий, `selected` и тот же победитель.
- «fails closed on invalid stored judge text» — succeeded-слот судьи с
  невалидным текстом и без `scores`: resume → 0 сессий, `failed`, слот
  помечен failed; следующий resume вызывает судью с `attempt=2`. Под
  исчерпанными `maxSteps`/`maxCost` конверсия в failed выполняется так же до
  гейтов — бюджетный отказ не маскирует невалидный текст.
- «resumes selected scores without a new judge session» — вручную (правка
  `run.json` после прогона) поставить `planFanout.status="selected"` со scores,
  удалить `PLAN.md`/`plan.json`; resume не вызывает судью, выбирает того же
  победителя и пишет план.
- «rejects stored scores whose recomputed winner differs» — подменить `winner`
  в `run.json` → `invalid_checkpoint` до сессии.
- «rejects scores for candidates outside the valid set» — добавить в `scores`
  индекс invalid-узла → `invalid_checkpoint` до сессии.
- «rejects a plan manifest outside the planning phase» — `planFanout` в
  `plan_review` → `invalid_checkpoint` до сессии.
- «rejects enabling plan fan-out over a legacy planning slot» — checkpoint с
  succeeded слотом `plan`, конфиг `n=2` → `invalid_input`, ноль сессий.
- «rejects a changed plan fan-out config on resume» — манифест `n=2`, конфиг
  `n=3`/`select=off`/`n=1` → `invalid_input`, ноль сессий.
- «runs one planner rework even when fan-out is configured» — `planRework=1`,
  `n=3` → один `plan`, ни одного `plan-g*`, ни судьи; счётчик 1.
- «retries only failed candidates after an all-invalid failure» — все сессии
  failed → resume вызывает недостающие слоты, не перезапускает succeeded
  невалидные.
- «keeps mode A fan-out working after a mode B wave» — `n=3` план + `review.n=2`
  на `plan_review` в одном прогоне: A-манифест валиден, `plan-g*` не считается
  orphan/unexpected.
- «rejects an orphan candidate generation without a manifest» — `plan-g9-node-0`
  без манифеста и без сводки → `invalid_checkpoint`.
- «keeps planFanoutGeneration equal to the active manifest» — манифест `gen=1`
  при counter 0 → `invalid_checkpoint`; counter 1 → ok; без манифеста слот
  `plan-g1-node-0` + `lastPlanFanout.generation=1` → ok; без сводки → 
  `invalid_checkpoint`.
- Существующие A-тесты (`stack.test.ts`, `fanout.test.ts`) зелёные без правок.
- `npm run typecheck` → 0 ошибок.

**Откат.** Без опоры на boundary-коммиты: `plan-fanout.ts` создан в C2 —
если он tracked (был коммит после C1+C2), `git checkout -- src/v2/plan-fanout.ts
src/v2/stack.ts src/__tests__/v2/stack.test.ts src/__tests__/v2/fanout.test.ts`
возвращает их к состоянию коммита и снимает правки C4; если файл ещё untracked
(коммитов не было), `git checkout` по нему — no-op, поэтому C4-правки
`plan-fanout.ts` снимаются удалением файла вместе с откатом C2 (`rm -f`), а
`stack.ts`/тесты — `git checkout` по tracked-файлам. Удалить тестовые
run-каталоги. Риск отката: старые checkpoint'ы не содержат новых полей и
читаются прежним кодом.

---

### C5. `plan-fanout-observability` — progress, `run.md`, артефакты

Выполнена: 2026-12-11, проверки green (evidence в ответе оркестратору)

**Type:** mechanical
**Files:** `src/v2/plan-fanout.ts`, `src/v2/pipeline.ts`, `src/v2/cli.ts`,
`src/__tests__/v2/plan-fanout.test.ts`, `src/__tests__/v2/pipeline.test.ts`,
`src/__tests__/v2/cli-stack.test.ts`

**Зачем.** SPEC §4.7/§8.2: оператор должен видеть кандидатов, причины
исключения, баллы и победителя в `run.md` и в прогрессе, а evidence — на диске.
Сейчас B-артефактов и строк нет.

**Что.**
- `plan-fanout.ts`:
  - `PlanFanoutProgressEvent` — union с plain-полями строго по таблице payload
    из C3 (`index`, `n`, `accent`, `valid`/`invalidReason`, `result`-поля,
    `winner`, `score`, `maxScore`, `tieBreak`); модуль **не импортирует**
    `stack.ts` (P2), `StepExecution` присваивается структурному
    `PlanFanoutProgressResult`;
  - `formatPlanFanoutProgress(event)` — точные строки:
    - start: `[stack] plan candidate 1/3 — accent: <текст или "none">`;
    - end valid: `[stack] plan candidate 1/3 — ok (12s, ~$0.0042)`;
    - end invalid: `[stack] plan candidate 1/3 — invalid: <причина> (12s, ~$0.0042)`;
    - end failed: `[stack] plan candidate 1/3 — failed: <error> (12s, unknown)`;
    - judge: `[stack] plan judge — ok|failed: <error> (12s, ~$0.0042)`;
    - selected: `[stack] plan selected — candidate 2 (score 17/20, tie-break unique)`;
  - `renderPlanFanoutRunSummary(manifest, summary)` → блок `## Plan fan-out`
    с таблицей `idx | accent | valid | score | cost | model` и строкой
    победителя; акцент берётся из узла манифеста, после очистки — из
    `lastPlanFanout.nodes[].accent` (в сводке он есть, C2/C3); idx 0 с пустым
    акцентом рендерится как `—`; активный манифест приоритетнее сводки.
- `pipeline.ts` `writeRunSummary` (`pipeline.ts:447`): после A-блока добавить
  `renderPlanFanoutRunSummary(state.stack?.planFanout, state.stack?.lastPlanFanout)`.
- `cli.ts` `printStackProgress` (`cli.ts:893-967`): новые события →
  `formatPlanFanoutProgress`. Функцию **экспортировать**, чтобы unit-тест
  доказал проводку, а не только форматтер.
- `runPlanFanout` (C3) пишет `plan-candidate-<idx>.json` (повтор —
  `-attempt-<N>`) и `plan-fanout.json|.md`; здесь — только формат/рендер, без
  изменения логики.
- `run.md`: блок B не ломает A-блок и таблицу Steps; на blocked/failed
  показывает то, что есть (`—` для отсутствующих полей).

**Зависимости/деградация.** Зависит от C3 (есть что рендерить) и C2 (типы).
Рендер — read-only по отношению к checkpoint; если поля нет — блок не выводится.
Невалидный манифест до рендера отсекается `assertPlanFanout*` (C4).

**Как проверить.**
- `node --import tsx --test src/__tests__/v2/plan-fanout.test.ts` → новые
  unit-тесты:
  - «prints the exact plan fan-out progress lines» — все пять форм строк
    (start, ok, invalid, failed, judge) и `selected` — байт-в-байт;
  - «renders the plan fan-out table from the active manifest and the stored
    summary» — таблица с активным манифестом; после очистки — из
    `lastPlanFanout`, включая `accent` (idx 0 → `—`);
  - «renders unknown cost as unknown» — unknown cost = `unknown`, не `$0`.
- `node --import tsx --test src/__tests__/v2/cli-stack.test.ts` → тест
  «prints plan fan-out progress through printStackProgress»: `mock.method`
  на `console.error`, вызов экспортированного `printStackProgress` для каждого
  события → точные строки; забытый `case` в switch роняет тест (switch без
  `default` молча теряет события).
- `node --import tsx --test src/__tests__/v2/pipeline.test.ts` → существующий
  рендер не сломан; `run.md` с B-блоком содержит таблицу кандидатов и строку
  победителя.
- `npm run typecheck` → 0 ошибок.

**Откат.** Если C2/C3/C4 закоммичены: `git checkout -- src/v2/plan-fanout.ts
src/v2/pipeline.ts src/v2/cli.ts src/__tests__/v2/plan-fanout.test.ts
src/__tests__/v2/pipeline.test.ts src/__tests__/v2/cli-stack.test.ts` —
включая тест-файлы, иначе новые тесты останутся и дерево будет красным. Если
`plan-fanout.ts`/`plan-fanout.test.ts` ещё untracked (коммитов не было),
откат C5 = снятие только добавленных C5-кейсов + `git checkout` по
tracked-файлам; полный откат без коммитов — откат цепочки C2→C5 (см. C2).
Артефакты на диске остаются, но не рендерятся.

---

### C6. `plan-fanout-dod` — фикстура DoD §8.5

Выполнена: 2026-12-11, проверки green (evidence в ответе оркестратору)

**Type:** mechanical
**Files:** `src/__tests__/v2/stack.test.ts`

**Зачем.** SPEC §8.5/Q6: приёмка — только fake-executor; нужен один
end-to-end fixture, доказывающий детерминизм при одинаковых выходах, hash guard
и отсутствие live-зависимости.

**Что.** Три теста на существующем `FakeExecutor`/`tempDir`:
1. «runs the full best-of-N fixture through plan_review with fake sessions»:
   `n=3`, три заданных плана, судья — заданные баллы, `plan_review: pass` →
   `implementing`; assert состава волны: ровно 3 вызова `executor.run` с
   `agent=options.agents.planner`, ids `plan-g1-node-0..2`, permissions
   planner read-only, и ровно 1 вызов судьи (`agent=options.agents.reviewer`,
   id `plan-g1-judge`); в `run.md` таблица B; `PLAN.md` = победитель.
2. «picks the same winner for three shuffled completion orders»: fake executor
   выдаёт три Deferred-ответа; в каждом из трёх прогонов промисы кандидатов
   резолвятся в разном порядке завершения (0-1-2, 2-0-1, 1-2-0); баллы судьи
   одинаковы → один и тот же `winner` и одинаковый hash `PLAN.md` во всех
   трёх прогонах. Ослабление «вызвать чистую selectPlanWinner на
   перестановках» удалено: чистая функция покрыта C2, здесь проверяется
   свойство волны (порядок коммитов/ответов), которого C2 не видит.
3. «fails before writing the plan when SPEC.md changes during the wave»: fake
   executor кандидата 0 перезаписывает `SPEC.md`; после волны — `failed`, план
   не записан, exit 1, hash guard сработал до записи; assert
   `executor.calls` не содержит судейской сессии (`agent=reviewer` → 0).
- Live/paid не вызывать; в тестах нет сети/`SessionExecutor`.

**Зависимости/деградация.** Зависит от C3/C4 (поведение) и C5 (рендер для
проверки `run.md`). Тесты не меняют production-код; падение = дефект C3–C5.

**Как проверить.**
- `node --import tsx --test src/__tests__/v2/stack.test.ts` → три новых теста
  проходят; остальные тесты файла зелёные.
- `npm run typecheck` → 0 ошибок.

**Откат.** `git checkout -- src/__tests__/v2/stack.test.ts`.

---

### C7. `docs-fanout-modeB` — docs delta

Выполнена: 2026-12-11, проверки green (evidence в ответе оркестратору)

**Type:** mechanical
**Files:** `src/v2/docs/fanout.md`, `src/v2/docs/config.md`,
`src/v2/docs/files.md`, `src/v2/README.md`, `invariants/fanout.md`,
`SYSTEM_INVARIANTS.md`, `INDEX.md`

**Зачем.** SPEC §8.5: поведение B (config, кандидаты, выбор, resume, `n=1`)
должно быть описано; инвариант C17 расширяется или получает новый пункт.
Сейчас `docs/fanout.md` прямо говорит «режим B не поддерживается».

**Что.**
- `src/v2/docs/fanout.md`:
  - заголовок/ввод: режимы A и B;
  - раздел B: `fanout.plan { n, select }`, дефолты, `n=1` off, `select` только
    `rubric`, ошибки конфига; кандидаты и акценты; рубрика/шкала/строгий JSON;
    выбор и tie-break; артефакты `plan-candidate-*`/`plan-fanout.*`; стоимость,
    preflight, resume/mixed-mode; `planRework`/`planLimitRework` (§4.5, Q5, Q7);
    «live не критерий»;
  - P10/P11 A остаются; B-поведение mixed-mode описать явно, **без копирования
    запрета A-P11**: для B `n=1` после завершённой волны **допустим** (план уже
    обычный, aggregate не переиспользуется); остальные B-аналоги — legacy
    `plan`-слот + `n>1` → ошибка, смена конфига при активном манифесте →
    ошибка, closed-поколение — evidence.
- `src/v2/docs/config.md`: раздела `fanout` сейчас нет (grep — 0 совпадений);
  **создать** раздел `fanout` (A + B) и описать в нём `fanout.plan`, `n 1..5`,
  `select`, дефолты и ошибки; строку «добавить в существующий раздел» не
  писать.
- `src/v2/docs/files.md`: добавить строку карты модулей
  `src/v2/plan-fanout.ts` (чистые функции B: акценты, судейская схема, выбор,
  assert'ы, progress/render) рядом с `src/v2/fanout.ts`.
- `src/v2/README.md`: строка `fanout.md` — «Fan-out режимы A и B: config,
  раскладка/fan-in (A), кандидаты/судья/выбор (B), артефакты».
- `invariants/fanout.md`: новый инвариант **C19 — stack fan-out mode B**
  (правило/почему/проверка) со ссылками на тесты C1–C6; C17 не ослабляется,
  добавить в C17 или C19 строку про scoping A-проверок (`plan-g*` не слот A,
  unexpected-слот A = префикс фазы/карты + generation-тег).
- `SYSTEM_INVARIANTS.md`: строка Fan-out → «C17 режим A, C19 режим B».
- `INDEX.md`: описание `src/v2/docs/fanout.md` → «режимы A и B»; строку
  `invariants/fanout.md` → «C17/C19»; строку DESIGN-FANOUT (строка 58) —
  «B — реализовано (C19)», C остаётся дизайном.

**Зависимости/деградация.** Зависит от финального поведения C3–C6 (описывать
только реализованное). Docs-only; runtime не меняется.

**Как проверить.**
- `grep -n "fanout.plan\|режим B\|C19" src/v2/docs/fanout.md src/v2/docs/config.md invariants/fanout.md SYSTEM_INVARIANTS.md INDEX.md src/v2/README.md`
  → все шесть файлов содержат ожидаемые упоминания (в `config.md` — созданный
  раздел `fanout`, в `README.md` — «режимы A и B»).
- `grep -n "plan-fanout.ts" src/v2/docs/files.md` → строка модуля есть.
- `grep -n "B — реализовано" INDEX.md` → строка DESIGN-FANOUT больше не
  называет B дизайном.
- `grep -n "Не поддерживаются: режим B\|режим B не поддерживается" src/v2/docs/fanout.md`
  → старый отказ не найден; новый раздел «Режим B» при этом допустим.
- `grep -n "n=1 после завершённой волны" src/v2/docs/fanout.md` → B-исключение
  из A-P11 записано явно.
- `npm run typecheck` → 0 ошибок (docs не влияют, проверка на случай правок кода).

**Откат.** `git checkout --` перечисленных документов.

---

### C8. `final-gate` — приёмка SPEC §8 и evidence

Выполнена: 2026-12-11, проверки green (evidence в ответе оркестратору)

**Type:** mechanical
**Files:** без правок кода; только прогоны и отчёт в `.context/`.

**Зачем.** SPEC §8/§6: «готово» подтверждается командами и выводом, а не
«должно работать». Нужен финальный прогон и сверка покрытия.

**Что.**
1. `npm run typecheck` → exit 0.
2. `npm test` → exit 0, 0 fail; отдельно убедиться, что suites
   `stack.test.ts`, `cli-stack.test.ts`, `card-stack.test.ts`, `config.test.ts`,
   `fanout.test.ts`, `plan-fanout.test.ts` зелёные.
3. Пройти таблицу §4 покрытия: каждая строка §8.1–§8.5 имеет карточку и
   названный тест/команду; незакрытых нет.
4. `git status --short` → только ожидаемые файлы (config, stack, plan-fanout,
   pipeline, cli, тесты, доки); `PLAN.md` — рабочий артефакт задачи.
5. Записать evidence в `.context/fanout-modeB-verification.md`: список
   фактически выполненных команд с exit codes/числом тестов и ссылками на
   тесты; отдельной строкой — «live/paid прогоны не запускались» (это
   утверждение обязательно, а не запрещённая строка). Секретов нет.
6. Коммит/пуш **не делать** без явной команды пользователя.

**Зависимости/деградация.** Зависит от C1–C7. Если тест красный — вернуть
карточку-владельца, не «подкручивать» ожидание.

**Как проверить.** Все команды выше → ожидаемый exit 0; таблица §4 без пустых
ячеек. Проверка отсутствия live — не grep по слову, а состав evidence: в
списке команд нет ни одного запуска на реальной модели (только `npm test` /
`npm run typecheck` / `node --import tsx --test …`), и evidence явно
фиксирует «live/paid не запускались».

**Откат.** Не требуется (нет правок кода).

## 4. Покрытие критериев приёмки SPEC §8

Все проверки — fake executor, без live (`РЕШЕНИЕ (Q6)`).

| SPEC §8 | Критерий (сокращённо) | Карточка | Проверка |
|---|---|---|---|
| 8.1 | нет блока/`n=1` → прежние сессии, `plan`, артефакты, `planLimitRework`, стоимость; манифеста нет | C1, C3 | «keeps strict n=1 behavior when plan fan-out is configured off» + «parses plan fan-out settings and applies defaults» + существующие suites |
| 8.1 | `n` 1..5; `0`/`6`/дробное/строка, неизвестный ключ, `fanout.implement` — ошибка | C1 | «rejects invalid plan fan-out n and select», «rejects unknown fan-out keys and phases» |
| 8.1 | `select` только `rubric`; отсутствие = `rubric`; `off/synthesis/human` при `n>1` — ошибка | C1 | «rejects invalid plan fan-out n and select» |
| 8.1 | существующие suites зелёные; `npm test`/`typecheck` успешны | C8 | прогон + evidence |
| 8.2 | `n=3` → ровно 3 read-only сессии planner, одна модель, акценты 0/1/2; никто не пишет файлы/`run.json` | C3 | «runs exactly n planner sessions with deterministic accents and one model» |
| 8.2 | только победитель в workdir; hash = победитель; проигравших нет | C3 | «writes only the winner plan and its hash» |
| 8.2 | детерминизм; равные баллы → меньший idx | C2, C6 | «selects the highest total with lowest-index tie-break», «picks the same winner for three shuffled completion orders» |
| 8.2 | невалидный судейский JSON → failed, план не записан, exit 1 | C3 | «fails the phase on invalid judge scores» |
| 8.2 | артефакт на кандидата (валидация/причина/модель/session/cost); `totalCost` = сумма; unknown ≠ `$0`; содержимое файлов | C3, C5 | «writes candidate and phase artifacts with validation reasons and chosen scores», «sums candidate and judge cost and keeps unknown distinct from zero», «renders unknown cost as unknown» |
| 8.3 | смесь `[валиден, не-JSON, >8]` → выбор среди валидных; причины; `planLimitRework` не выставлен | C3 | «excludes invalid candidates while at least one is valid» |
| 8.3 | все невалидны → failed, exit 1, `PLAN.md` не перезаписан | C3 | «fails the phase when every candidate is invalid without touching PLAN.md» |
| 8.3 | сессия кандидата упала при ≥1 валидном → выбор в том же прогоне | C3 | «continues selection when one candidate session fails and others are valid» |
| 8.3 | preflight unknown-цены planner/судьи при `--max-cost` → 0 сессий; `maxSteps` меньше остатка → отказ до волны; unknown-цена судьи в сессии → failed без плана | C3 | «aborts before any session when the planner price is unknown under --max-cost», «aborts before any session when the judge price is unknown under --max-cost», «rejects a wave when maxSteps leaves fewer sessions than runnable», «fails the phase when the judge session cost is unknown under --max-cost» |
| 8.3 | после выбора `changes_requested` → один `planRework` одиночным планером; повтор → `blocked` exit 2; счётчик не ×N | C3, C4 | «routes a changes_requested plan to one single-planner rework», «runs one planner rework even when fan-out is configured» |
| 8.4 | crash: succeeded кандидат не повторяется; pending/in-flight добираются; failed — только при 0 валидных, `attempt+1` | C4 | «resumes a wave without repeating succeeded candidates», «retries only pending and in-flight candidates when a valid candidate exists», «retries only failed candidates after an all-invalid failure» |
| 8.4 | судья отработал, crash до записи → reparse без сессии, тот же победитель; failed-судья → только судья `attempt+1` | C4 | «reparses stored judge text instead of a new judge session», «fails closed on invalid stored judge text», «retries a failed judge session and only the judge», «resumes selected scores without a new judge session», «rejects stored scores whose recomputed winner differs» |
| 8.4 | смена `fanout.plan` на resume при манифесте → `invalid_input` до сессии; тот же конфиг → та же волна | C4 | «rejects a changed plan fan-out config on resume» |
| 8.4 | упавшие при ≥1 валидном не блокируют выбор; resume после failed (0 валидных) повторяет только упавшие | C3, C4 | «continues selection when one candidate session fails and others are valid», «retries only failed candidates after an all-invalid failure» |
| 8.4 | generation↔counter и отсутствие манифеста не проходят как evidence без закрытой сводки | C4 | «keeps planFanoutGeneration equal to the active manifest», «rejects an orphan candidate generation without a manifest» |
| 8.5 | fake fixture 3 планера + судья; детерминизм при разном порядке завершения; SPEC-hash guard во время волны | C6 | «runs the full best-of-N fixture through plan_review with fake sessions», «picks the same winner for three shuffled completion orders», «fails before writing the plan when SPEC.md changes during the wave» |
| 8.5 | docs delta: `fanout.md`, `config.md` (раздел создан), `files.md`, `README.md`, `invariants/fanout.md` (C17/C19), `SYSTEM_INVARIANTS.md`, индекс | C7 | grep-проверки C7 |
| 8.5 | live/paid не запускается и не заявляется | C8 | состав evidence: только test/typecheck-команды + явное утверждение |

Примечание к §8.3/§8.4: «валидный кандидат» — это succeeded-слот, чей текст
прошёл `parseStackPlan`; упавшая/прерванная сессия валидной не становится
(§4.5). Если после терминальной волны остался ≥1 валидный — выбор идёт в том
же прогоне, failed-сессии его не блокируют, а resume не перезапускает
упавших. Если валидных 0 — `failed`, и тогда resume повторяет только
failed/interrupted слоты (§1.1).

## 5. Что этот план сознательно не делает

- Не реализует `synthesis`, `human`, волну на переделке, разные модели на idx
  (SPEC Q1/Q4/Q7; §1.5).
- Не трогает режим A, его манифест, aggregate и routing; только сужает его
  orphan/unexpected-slot проверки, чтобы `plan-g*` не считался слотом A.
- Не меняет `StackPlan`, `verdict.ts`, `roles.ts`, `stack-plan.ts`, права,
  агентов, CLI-флаги, `pricing.ts`, `registry.ts`.
- Не вводит режим C1 (adapter «план → доска»), режим C2 (шарды), handoff
  stack→team, board/team, `card-stack` mini-stack, V1.
- Не делает live/paid прогонов и не считает их evidence.
- Не коммитит и не пушит: точки коммита — только по команде пользователя.

**Следующий шаг после B (вне плана):** режим C1 — adapter «план → доска»
отдельной задачей (SPEC §5, DESIGN-FANOUT §14). Handoff stack→team — после C.

## 6. Точки остановки и коммита

1. После C1+C2: unit-зелёные, runtime-поведение не изменилось.
2. После C3: рабочий S1/S3/S4/S5 на fake executor; одиночный путь не изменён.
3. После C4: resume/mixed-mode и сосуществование с A.
4. После C7: docs delta.
5. После C8: финальный gate и evidence.

Коммит на любой точке — **только после явной команды пользователя**. До неё
рабочее дерево содержит незакоммиченные изменения; архивация задачи (перенос
SPEC/PLAN в `tasks/2026-12-11-fanout-modeB/`) выполняется после закрытия, не
в этом плане.
