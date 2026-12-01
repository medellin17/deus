VERDICT: pass

# Plan review #2 — implementer split (закрытие M1–M9)

> Дата: 2026-12-01
> Объект: обновлённые `SPEC.md` и `PLAN.md` (task `2026-12-01-implementer-split`)
> Метод: повторные проходы 0, A–E3 и свод F по skill `plan-reviewer`; проверка
> реального кода `src/v2/*` и тестов. Первый отчёт (`...-implementer-split.md`)
> не изменялся.
> Итог: M1–M9 закрыты по дизайну; Critical/Major не осталось. Открытые пункты —
> только Minor: точность тестовых evidence, две формулировки SPEC/PLAN и три
> места документации. Их можно закрыть в C1–C5 без пересмотра архитектуры.

## Проход 0. Соответствие SPEC

- A1–A7 разложены по C1–C5, у каждого пункта есть команда или тест.
- Non-goals не размыты: `team.ts`, `board.ts`, `swarm.ts`, legacy
  `build/fix/audit` не меняются. `pricing.ts` — требование R5.
- Новых внешних зависимостей и сетевых входов нет. Новый ввод (`kind`,
  `BLOCKED`, модель live-агента) проходит строгие парсеры/резолвер.
- Архитектурно план закрывает прошлые дыры: маршрут сведён к `agentFor`,
  `state.plan` объявлен зеркалом, A4 стоит на всех входах, где возможен
  локальный маршрут, а эскалация вынесена в ветку `implementing`.

## Findings

### [Critical]

Нет.

### [Major]

Нет. M1–M9 закрыты; ниже — только Minor.

### [Minor]

#### m1. SPEC R5/§3.1 не перечисляют сброс `cardEscalated`/`escalationFeedback` при verify-rework

**Где:** `SPEC.md` R5 (строки 125-127: сброс «при переходе на следующую карточку
и после plan-rework»), §3.1 (строки 167-169: `verifying --changes_requested+code
--> implementing(paid), cardRework=1` без сброса), `PLAN.md` C4 (строки 256-257:
сброс также «при verify-rework»).

**Почему это дыра.** План сбрасывает `cardEscalated`/`escalationFeedback` при
verify-rework, SPEC — нет. Поведение плана лучше (старый BLOCKED локала не
должен попадать в промпт платного rework вместе с findings verifier), но
контракт SPEC и PLAN расходятся. При проверке «SPEC vs PLAN» это выглядит как
незаявленное расширение.

**Минимальная правка.** Добавить «и при verify-rework» в R5 и в переход §3.1
(`verifying --changes_requested+code --> ... cardEscalated=false,
escalationFeedback=undefined`), либо убрать сброс из C4 и оставить старый
feedback (хуже). Предпочтительно первое.

#### m2. SPEC R1 «Planner обязан вернуть `kind` в каждой карточке» против card-rework

**Где:** `SPEC.md` R1 строки 61-62 (обязанность) и 66-70 (card-rework: чужим
карточкам метку не добавлять); `PLAN.md` C1 строки 129-130 (различает «обычный
planner» и card-rework).

**Почему это дыра.** Буквально SPEC требует `kind` в каждой карточке, а
card-rework-план обязан сохранить чужие карточки без метки. PLAN уже развёл
эти правила, SPEC — нет. Модель/ревьюер могут выбрать неверную трактовку.

**Минимальная правка.** В R1 заменить «Planner обязан…» на «Обычный planner
обязан…», а в card-rework явно разрешить `kind` только пересматриваемой
карточке.

#### m3. SYSTEM_INVARIANTS C12 и README: два места, которые M1/M2 меняют, но C5 называет не полностью

**Где:** `SYSTEM_INVARIANTS.md:193` (C12: «all other cards deep-equal» + check
`assertSingleCardRevision`), `:197` (BLOCKED-маршруты); `PLAN.md` C5 строки
295-297 (C12 упомянут только как «needs-exploration от локала/платного»);
`src/v2/README.md:198` («StackPlan … не выбирает агентов сама»), `:527`
(глобальные agent definitions допустимы).

**Почему это дыра.** После M1 нетронутые карточки сравниваются без `kind` и
берутся из старого объекта; C12 «all other cards deep-equal» и его check
описывают уже не то поведение. После M2 план выбирает агента по `kind`, поэтому
строка README «не выбирает агентов сама» ложна. C5 говорит «C12
(needs-exploration)» и «README: маршрут», но не фиксирует эти два конкретных
противоречия; doc-writer может их пропустить.

**Минимальная правка.** В C5 добавить: C12 — «нетронутые карточки в
сохранённом плане берутся из старого объекта; `kind`, добавленный planner'ом
чужим карточкам, игнорируется; check — `mergeSingleCardRevision`»; README —
явно переписать строку 198 и добавить источник модели локала (live-список) и
установку агента.

#### m4. Тестовые evidence для A1/A4/A7 и сбросов неполные

**Где:** `PLAN.md` C4 строки 259-273 (список тестов), C2 строки 179-182
(тесты модели); `src/__tests__/v2/stack.test.ts:60-75` (`ok()` жёстко ставит
`model: "test/model#high"`), `:77-93` (`FakeExecutor`).

**Почему это дыра.** Список тестов покрывает переходы, но не доказывает
несколько acceptance-деталей:

- **A1 «card-01-*.md содержит агента и его модель»:** `FakeExecutor.ok`
  возвращает константную модель; тест `mechanical → local` проверит агента, но
  не то, что в `step.model`/артефакте стоит live-модель локала. Нужно
  утверждать `input.step.model === implementerLocalModel` или возвращать
  `input.step.model` из fake.
- **A4 «с `--model` модель считается явным выбором»:** в C2 это правило есть, в
  C4-списке только негативный кейс «без модели → failed». Нужен позитивный
  тест: mechanical + local без модели + `modelExplicit: true` → проходит.
- **A7 «модель из live-списка, а не из workdir-реестра»:** `roles.test.ts`
  должен использовать workdir-реестр с `implementer-local.md` и **другой**
  моделью, а live `PlanAgent.model` — bonsai; иначе тест не отличает live от
  реестра.
- **Сброс `cardEscalated`:** нет теста «две mechanical-карточки: первая
  эскалирована, вторая всё равно идёт в локал» (SPEC §6 п.3) и «replanning
  pass после эскалированной карточки снова ведёт mechanical-карточку в локал».
- **Сброс `escalationFeedback`:** нет негативной проверки, что промпт
  verify-rework/next-card/plan-rework **не** содержит старый BLOCKED локала.
- **`state.plan` mirror:** тест «resume с расхождением/отсутствием зеркала»
  заявлен в таблице инвариантов (PLAN строка 57), но не в C4-списке.
- **Preflight:** нет теста `runStack` preflight с live-моделью локала под
  `--max-cost` (free bonsai и unknown local model).

**Минимальная правка.** Добавить перечисленные assertions в C4/C2 (это
аддитивно, без изменения дизайна). Иначе A1/A4/A7 и сбросы остаются
«заявленными», а не доказанными.

#### m5. `state.plan` — зеркало не только для `run.md`/артефактов: его читает CLI-preflight на resume

**Где:** `PLAN.md` design brief строки 28-31 («зеркало для `run.md` и
артефактов»); `src/v2/cli.ts:2018-2022` (`steps = planToSteps(state.plan)`),
`:2046-2061` (`preflightCostCap(... steps.map(modelFor) ...)`); `PLAN.md` C4
строки 245-247 (пересборка зеркала в `implementing`).

**Почему это дыра.** На resume CLI-preflight резолвит модели по `state.plan`.
Если зеркало устарело/отсутствует, локальный шаг в preflight получит
profile/registry/run-fallback, а не live-модель локала; `runStack`-preflight и
сам шаг используют `step.model`/live. Ранний cost-preflight и фактический шаг
могут смотреть на разные модели. Это не ошибка маршрута, но описание зеркала
неполное и маскирует разницу двух preflight'ов.

**Минимальная правка.** В C4/design brief указать, что `state.plan` читают
`run.md` **и** resume-preflight; на resume зеркало должно быть актуально до
preflight (или `runStack`-preflight с локальным шагом остаётся единственным
enforcement, и это надо сказать явно). Проверить сценарий `--max-cost` +
live-only local model.

#### m6. `assertReplanProgress` не валидирует `cardEscalated`/`escalationFeedback` в `replanning`-чекпоинте

**Где:** `src/v2/stack.ts:268-278` (`assertReplanProgress`), `:1766-1772` и
`:2056-2062` (replanning создаётся spread'ом из implementing/verifying, поля
могут присутствовать), `SPEC.md` §3.1 строки 149-151 («Невалидный
`cardEscalated` (строка, число) — ошибка чекпоинта»).

**Почему это дыра.** `assertCardProgress` покрывает `implementing`/`verifying`/
`closing`, но `replanning` — отдельный `assertReplanProgress`. Если в
replanning-чекпоинте окажется `cardEscalated: "yes"` (ручная правка/частичный
checkpoint), он пройдёт без ошибки; `replanning`-pass потом сбросит поле, но
инвариант «невалидный тип — ошибка чекпоинта» нарушен.

**Минимальная правка.** В `assertReplanProgress` проверять optional
`cardEscalated` (boolean) и `escalationFeedback` (non-empty string), либо
вынести общий helper для обоих accessor'ов.

#### m7. Проводка `escalationFeedback` в промпт недоописана

**Где:** `PLAN.md` C3 строки 202-210 (`buildStackImplementPrompt` получает
`executor`), C4 строки 245-254 (`шаг получает ... escalationFeedback`), C4
строки 273 (тест «escalationFeedback виден»).

**Почему это дыра.** В `buildStackImplementPrompt` уже есть `reworkFeedback`
(findings verifier). Новый `escalationFeedback` (BLOCKED локала) — другой канал;
план не говорит, отдельная ли это секция/аргумент и как она сосуществует с
`reworkFeedback`/`gateFeedback`. Тест проверяет только присутствие, не
отсутствие перепутанных каналов.

**Минимальная правка.** Зафиксировать сигнатуру (`executor`, `escalationFeedback`,
`reworkFeedback` — отдельные секции) и добавить негативную проверку: промпт
verify-rework не содержит старый `escalationFeedback`, а промпт после
эскалации не выдаёт BLOCKED локала за findings verifier.

#### m8. Артефакт локального шага остаётся `succeeded` после эскалации

**Где:** `src/v2/stack.ts:1276` (`executeStackStep` пишет артефакт до разбора
BLOCKED), `PLAN.md` C4 строки 250-254 (caller ставит `status="failed"`,
`error="escalation pending"`, persist).

**Почему это дыра.** BLOCKED — это `StepExecution` со `status: "succeeded"`;
`runChangeStep` уже записал `step-XX-implement-<card>.md` как succeeded, затем
caller меняет `state.steps[index]` на failed и пишет `run.json`, но артефакт не
перезаписывает. `run.md` показывает failed, а ссылка ведёт на succeeded-артефакт
локала. Это evidence-несогласованность, не ошибка перехода.

**Минимальная правка.** После установки `escalation pending` вызвать
`writeStepArtifact` ещё раз (или явно записать, что base-артефакт — вывод
локала, а `-attempt-N` — платного; но для pending-маркера лучше перезапись).

#### m9. Формулировка риска #1 «двойной расход» шире фактической гарантии

**Где:** `PLAN.md` риски строки 333-334; `SPEC.md` §3.1 строки 175-177.

**Почему это дыра.** `failed: "escalation pending"` гарантирует: (а) локал не
запустится снова; (б) карточка не считается выполненной до платного вызова.
Но если процесс упадёт **после** старта платной сессии, resume снова вызовет
платного (существующая at-least-once семантика всех paid-шагов). Тест
«`run.json` между вызовами» проверяет только окно до сессии. Заголовок
«двойной расход» обещает больше, чем есть.

**Минимальная правка.** Уточнить: маркер предотвращает повторный локальный
вызов и ложное «done», но не дублирование платной сессии после её старта (как
у любого paid-шага); evidence — `run.json` до платного вызова.

#### m10. A4 на каждом входе в `implementing` проверяет весь план, включая уже эскалированную текущую карточку

**Где:** `PLAN.md` C4 строки 232-233, 245-246, 270-271
(`assertMechanicalAgents(plan, agents, modelExplicit)` на всех входах);
`SPEC.md` A4 строки 192, S4 строки 44-50.

**Почему это дыра (в мягкой форме).** Если текущая карточка уже
`cardEscalated=true` и маршрут оплачен, A4 всё равно требует
`implementerLocal`/модель для всего плана. При resume после удаления локала
run упадёт, хотя текущая карточка могла бы дойти платным. SPEC S4 допускает
консервативную остановку (в плане есть mechanical), поэтому это не ошибка, но
план не фиксирует выбор: «проверяем весь план» vs «только карточки, которые ещё
маршрутизируются в локал».

**Минимальная правка.** Явно записать выбранную семантику. Если весь план —
добавить в A4-тест кейс «эскалированная текущая карточка + локал удалён →
failed»; если только pending — исключить `cardEscalated`-карточку и
`cardRework>0` из проверки. Сейчас тесты используют локал присутствующим, и
выбор не зафиксирован.

#### m11. `state.stack.agents` — третий список агентов; в плане не сказано, что он не источник маршрута

**Где:** `PLAN.md` C2 строки 174-175 (`StackCore.agents`/`RunStackOptions.agents`
→ `StackAgents`, валидация optional); `src/v2/stack.ts:1322-1329` (resume
копирует checkpoint), `:280-287` (`assertStackState` валидирует `agents`);
`src/v2/cli.ts:2030-2033` (live `resolveStackAgents` в `options.agents`).

**Почему это дыра (в мягкой форме).** После M2 источники такие: `agentFor` —
маршрут, `state.plan` — зеркало, `options.agents` (live) — вход `agentFor`,
`state.stack.agents` — запись в чекпоинте. План говорит «чекпоинт agents
читает optional-поле», но не говорит, что `state.stack.agents` — audit-запись,
а не источник маршрута/A4. Иначе при resume с расхождением checkpoint-агентов
и live-списка возникает вопрос, какой список главный.

**Минимальная правка.** В C2/R2 одной фразой: маршрут и A4 используют live
`options.agents`; `state.stack.agents` — audit-запись, проверяемая
`assertStackState`, но не маршрут. Тогда «второго источника» не остаётся и в
документации.

## Что проверено и подтверждено

### M1 — legacy-rework и `kind`

- `assertSingleCardRevision` (`PLAN.md` C1, `stack.ts:967-996`) теперь
  сравнивает нетронутые карточки без `kind`, а `mergeSingleCardRevision`
  собирает новый план из **старых** объектов чужих карточек и карточки planner'а
  для целевой. Это сохраняет чужие карточки байт-в-байт: `renderStackPlanMarkdown`
  рендерит старые объекты, `serializeStackPlan` — их же; цель меняется только в
  целевой секции.
- Kind-only целевой карточки проходит: target deep-equal с old **не** равен,
  поэтому `assertSingleCardRevision` не отвергает; merge берёт target с новым
  `kind`; render печатает `- Тип:`. Полностью идентичная target отклоняется
  существующей проверкой «unchanged».
- Чужие карточки с добавленным `kind` игнорируются (strip/merge); planner не
  может переклассифицировать не-целевую карточку. Это закрывает и M1, и
  инвариант «planner не добавляет метку чужим».
- Golden fixture и тест legacy-ревизии перечислены в C1; `readCheckedPlan`
  покрывается legacy-чекпоинтом в C4. M1 закрыт.

### M2 — один источник маршрута

- `agentFor(card, progress, agents)` — единственная функция маршрута
  (SPEC R3, PLAN design brief). `state.plan[current].agent` — зеркало,
  записываемое тем же `persistRunState`; resume пересчитывает маршрут и
  пересобирает зеркало при отсутствии/расхождении. `state.plan` не читается для
  выбора агента шага.
- `state.stack.agents` не используется `runStack` для маршрута; используется
  live `options.agents`. Это подтверждается текущим кодом (`stack.ts:1322-1329`,
  `cli.ts:2030-2033`); документарная неясность — m11.
- `agentFor` покрывает `cardEscalated`, `cardRework>0` и `kind`; запрещённое
  состояние `cardEscalated=true` + локальный маршрут невозможно, потому что
  флаг проверяется первым.

### M3 — A4 на resume-путях

- A4 вызывается в `planning` (до `writePlanFiles`), `plan_review` (после
  `readCheckedPlan`, до reviewer), `implementing` (после `readCheckedPlan`, до
  сессии/базового gate) и `replanning` (после merge/`assertSingleCardRevision`,
  до reviewer). Это покрывает все пути, где возможен локальный маршрут:
  `discovering` не имеет плана; `verifying` — verifier; `closing` — всегда
  платный implementer. Обхода A4 через эти три фазы нет по дизайну.
- В `replanning` A4 проверяет **merged**-план (с новым `kind` целевой
  карточки), а не старый; kind-only переклассификация exploratory→mechanical
  поэтому не проскочит.
- `--model` (`modelExplicit`) снимает требование модели локала; это
  зафиксировано в SPEC R6 и PLAN C2. Позитивный тест — m4.

### M4 — BLOCKED по фактическому исполнителю

- Класс проверяется по `outcome.result.agent`, а не по `step.agent`/`card.kind`
  (SPEC R4, PLAN C4). Любой BLOCKED локала — эскалация: `spec`/`plan`/
  `impossible` не тратят planner и не останавливают run; `escalationFeedback`
  сохраняет evidence/conflict.
- Платный `needs-exploration` → `plan` (replanning); старые классы платного
  работают как раньше. Промпт параметризован исполнителем (C3), платный не
  получает локальный контракт.
- Невалидный BLOCKED по-прежнему fail-closed: `parseImplementerBlock`
  (`block.ts:35-74`) не меняет строгость; расширяется только union.

### M5 — модель локала из live-списка

- `PlanAgent.model?: string` (`planner.ts:12-15`) и `toPlanAgents`
  (`agents.ts:16-30`) с существующим `modelRef` (`:32-35`) дают живой модели
  локала попасть в `StackAgents.implementerLocalModel`; `resolveStackAgents`
  берёт её из `PlanAgent`, а не из `loadRegistry(workDir)`.
- `resolveStepModel` (`model.ts:94-118`) ставит `step.model` **до** profile и
  registry, поэтому live-модель локала побеждает default profile и workdir
  registry. `--model` остаётся первым приоритетом (R6).
- A4 «нет модели и нет `--model` → failed» использует `modelExplicit`; это
  закрывает тихий платный fallback. `PlanAgent.model` не ломает planner:
  `buildPlannerPrompt` использует только `name`/`description`, `validatePlan` —
  только имя агента; `toAgentRefs`/team не меняются. `agents.test.ts` проверяет
  только `name`, так что добавление поля не ломает существующие тесты.
- `bonsai/bonsai` в `FREE_MODELS` (`pricing.ts:25-29`) с `withoutVariant`
  (`:31-33`) даёт `estimateCost` 0, `resolveCost` `cost:0, costKnown:true` и
  проходит `preflightCostCap`; `isStepCostKnown`/`totalCost` принимают. Этого
  достаточно для pricing; резолв модели — отдельно (закрыт выше).

### M6/M7/M8 — эскалация, бюджет и pending

- Эскалация — в ветке `implementing` после `runChangeStep → blocked`;
  `runChangeStep` фазу не меняет и продолжает обслуживать `closing`
  (`stack.ts:1408-1535`, `:1755-1776`, `:2133`).
- `gateAttempt=0` при эскалации даёт платному attempt 1 и собственный
  gate-retry; `requireChanges=false` (`progress.cardPlanRework === 0 &&
  !progress.cardEscalated`) снимает ложный «produced no changes» после diff
  локала. Оба поля ставятся в том же чекпоинте, что `cardEscalated`.
- Pending-маркер: локальный результат помечается `failed`/`escalation pending`
  до рекурсии; платный `runChangeStep` видит `status !== "succeeded"` и
  выполняет платный вызов, а не повторно парсит BLOCKED локала. `state.plan`
  зеркало обновляется в том же `persistRunState`. Падение между маркером и
  сессией не запускает локала снова; падение после старта платной сессии может
  повторить платную попытку (существующая at-least-once, m9).

### M9 — документация

- C5 перечисляет C13 и правки C1/C4/C5/C12, README, ARCHITECTURE; это
  закрывает основной пробел M9. Остались две точные формулировки (C12
  deep-equal/merge, README «не выбирает агентов сама») — m3.

### Тесты и SPEC/PLAN

- `FakeExecutor` (`stack.test.ts:77-93`) умеет ветвить поведение по
  `input.step.id`/`input.step.agent` и переживает resume; этого достаточно для
  A1–A5, A7 и сценариев эскалации.
- A2–A6 покрыты перечисленными тестами; A1/A4/A7 и сбросы требуют
  дополнительных assertions (m4), но дизайн плана их не блокирует.
- SPEC §3.1, R1–R6, A1–A7 и PLAN C1–C5 согласованы по маршруту, состоянию и
  контрактам. Остались две формулировки SPEC (m1, m2) и две документации
  (m3); это не архитектурные противоречия.

## Допущения

План держится на следующих допущениях; при их нарушении вердикт нужно
пересмотреть:

1. `agent.list` действительно отдаёт модель глобального `implementer-local`
   (live-список включает глобальные agent definitions). Если для target-проекта
   live-список пуст/не содержит локала, сработает A4 — это ожидаемо.
2. Локальный провайдер `bonsai/bonsai` либо не отдаёт стоимость, либо она
   реально нулевая. Если провайдер начнёт отдавать положительный `cost`,
   `resolveCost` его учтёт (FREE_MODELS — только fallback), но `--max-cost`
   preflight продолжит считать модель free; это условие пересмотра.
3. Планировщик следует промпту и не пытается переклассифицировать чужие
   карточки; runner всё равно защищён strip/merge.
4. `state.plan` на resume либо есть, либо пересобирается; при отсутствии
   прошлые фактические маршруты (эскалации) в зеркале теряются, но маршрут
   текущей карточки считается из `agentFor`, а `run.md` «## Steps» хранит
   фактические агенты.
5. Targeted review действительно отличает kind-only переклассификацию от
   содержательной правки; структурная проверка это не решает.

## Свод

- `[Critical]`: нет.
- `[Major]`: нет.
- `[Minor]`: 11 (m1–m11): две формулировки SPEC, одна документарная пара
  C12/README, тестовые evidence A1/A4/A7 и сбросов, два уточнения об
  `state.plan`/`state.stack.agents`, `assertReplanProgress`, проводка
  `escalationFeedback`, артефакт локального шага, формулировка риска #1 и
  семантика A4 для эскалированной карточки.

M1–M9 закрыты. Открытые пункты не меняют архитектуру и закрываются в C1–C5
(тесты/доки/две фразы SPEC). Блокирующих дыр нет.

**План готов к реализации.**
