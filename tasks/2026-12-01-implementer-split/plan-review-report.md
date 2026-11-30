VERDICT: fail

# Plan review — implementer split (локальная модель на mechanical-карточки)

> Дата: 2026-12-01
> Объект: `SPEC.md` (task `2026-12-01-implementer-split`), `PLAN.md`
> Метод: проходы 0, A–E3 и свод F по skill `plan-reviewer`; выполнены
> последовательно в основном контексте, субагенты не вызывались.
> Проверен реальный код: `src/v2/stack.ts`, `stack-plan.ts`, `roles.ts`,
> `block.ts`, `pricing.ts`, `cli.ts`, `pipeline.ts`, `executor.ts`, `model.ts`,
> `registry.ts`, `worktree.ts`, тесты `src/__tests__/v2/{stack,stack-plan,roles,block,pricing}.test.ts`,
> `SYSTEM_INVARIANTS.md`, `src/v2/README.md`.

## Проход 0. Соответствие SPEC

- A1–A6 разложены по C1–C5, у каждого пункта есть проверка. Покрытие по форме
  полное.
- Non-goals не размыты: `team.ts`, `board.ts`, `swarm.ts` и legacy
  `build/fix/audit` не меняются. Глобальное изменение `pricing.ts` — это R5
  SPEC, а не scope creep.
- Новых внешних зависимостей, сетевых точек входа и прав нет. Новый ввод —
  `kind` карточки и класс `BLOCKED`: оба идут через строгие парсеры.
- Ниже — дыры не в покрытии, а в переходах состояния, резолве модели и
  совместимости с legacy. Без их закрытия план не готов к коду.

## Findings

### [Major] M1. Legacy plan-rework ломается об optional `kind`

**Где:** `src/v2/stack.ts:967-996` (`assertSingleCardRevision`, deep-equal для
всех нетронутых карточек), `src/v2/stack.ts:586-589` (промпт card-rework:
«Остальные карточки верни байт-в-байт»), `src/v2/stack-plan.ts:11-21`
(`kind?`), `PLAN.md` C1 строки 110-125 («Planner-промпт … требует `kind` в
каждой карточке»), `PLAN.md` C4 строки 230-235.

**Проблема.** Для legacy-плана карточки не содержат `kind`. Планировщик,
следуя C1, добавит `kind: "exploratory"` **всем** карточкам. Тогда
`assertSingleCardRevision` увидит у нетронутых карточек лишнее поле и бросит
`card rework changed unrelated card` → run уходит в `blocked`. A5 («старый
план резюмится») перестаёт выполняться на любом plan-дефекте legacy-прогона.
Если же планировщик будет следовать правилу «байт-в-байт», он нарушит C1
(«`kind` в каждой карточке»); план не говорит, какое правило приоритетнее.
Обратная дыра: карточка, у которой изменился **только** `kind`, проходит
проверку «not unchanged» и принимается как пересмотр без содержательной правки.

**Минимальная правка плана.** В `assertSingleCardRevision` сравнивать
нетронутые карточки после удаления `kind` (или нормализовать отсутствие в
`"exploratory"`), а для пересматриваемой карточки требовать изменения не только
`kind` (либо явно разрешить kind-only смену маршрута и сказать это в C4).
В C1 развести два промпта: обычный планировщик обязан вернуть `kind`; card-rework
сохраняет все поля нетронутых карточек и может добавить/изменить `kind` только
у пересматриваемой. Добавить тест: legacy-план из двух карточек без `kind`,
планировщик возвращает нетронутую карточку с `kind:"exploratory"` и
пересмотренную с содержательной правкой — ревизия принимается.

### [Major] M2. Маршрут имеет два источника правды: `agentFor` и `state.plan`

**Где:** `PLAN.md` design brief строки 40-42 («state.plan … Resume читает
`state.plan[currentCard]`») против C4 строки 224-225 (`agentFor`; `state.plan`
«синхронизируется»); `SPEC.md` R3 строки 76-79; `src/v2/stack.ts:1737-1754`
(шаг сейчас строится с `options.agents.implementer`), `1367-1388`
(`cardProgress`), `1322-1329` (resume копирует checkpoint, но агенты берутся из
`options.agents`); `src/v2/cli.ts:2030-2033` (`resolveStackAgents` — живой
список, не checkpoint).

**Проблема.** План одновременно утверждает, что маршрут — чистая функция
`agentFor`, и что resume читает `state.plan`. Если реализовать только
`agentFor`, требование R3 «resume берёт агента из сохранённого state.plan»
не выполнено; при удалённом/недоступном `implementer-local` на resume
`agents.implementerLocal` равен `undefined`, и в `PipelineStepDef.agent`
попадает `undefined` (падение сессии или невнятная ошибка). Если реализовать
только `state.plan`, ломается checkpoint без поля (теоретический legacy/частичный
checkpoint) и неверный/устаревший agent в `state.plan` после ручной правки.
Одинаково плохо и то, что `state.plan` и `cardEscalated` пишутся двумя
присваиваниями: план говорит «в том же `persistRunState`», но не фиксирует
инвариант их согласованности.

**Минимальная правка плана.** Объявить один источник правды. Рекомендуется:
`agentFor(card, progress, agents)` — единственный маршрут; `state.plan[current].agent`
— зеркало, записываемое в том же `persistRunState`; на чтении, если `state.plan`
отсутствует, пересобрать его из `readCheckedPlan`; если маршрут требует локала,
а `agents.implementerLocal` нет — `failed` с id карточки **до** сессии. Добавить
resume-тест: mechanical-план, фаза `implementing`, `agents` без локала →
`failed`, ни одной сессии.

### [Major] M3. A4 не выполняется на resume-путях

**Где:** `PLAN.md` C4 строки 211-223 (только `planning` и `replanning`);
`src/v2/stack.ts:1596-1670` (`plan_review`), `1722-1736` (вход в
`implementing`), `2087-2103` (переход на следующую карточку), `1813-1824`
(`replanning`).

**Проблема.** A4 закрывает только первый парсинг плана и пересмотр карточки.
Resume в `plan_review` (локальный агент удалён между планированием и ревью)
пропускает A4 и доходит до reviewer — прямое нарушение инварианта «mechanical
без `implementer-local` не доходит до reviewer». Resume в `implementing` для
второй/следующей mechanical-карточки тоже пропускает A4: `agentFor` вернёт
`undefined` или шаг уйдёт на платную модель без явного решения. Тот же разрыв —
на переходе к следующей карточке после verify pass.

**Минимальная правка плана.** Вызывать `assertMechanicalAgents` (или проверку
только текущей/оставшихся карточек) при входе в `plan_review` и при каждом
входе в `implementing`, включая переход на следующую карточку; при провале —
`finish("failed")` до любой сессии и до reviewer. Добавить тесты resume для
`plan_review` и `implementing` без локала.

### [Major] M4. Локал может вернуть `impossible|plan|spec` и обойти эскалацию

**Где:** `src/v2/block.ts:3,57-60` (общий парсер принимает три класса),
`src/v2/stack.ts:1755-1776` (ветка blocked: `spec` → blocked, затем
`cardPlanRework`, затем `replanning`; проверки «кто вернул» нет),
`PLAN.md` C3 строки 181-192, C4 строки 226-229; `SPEC.md` R4 строки 86-93.

**Проблема.** План маппит по агенту **только** `needs-exploration`. Слабая
локальная модель, скопировавшая старый контракт, вернёт `plan` → runner потратит
платный `cardPlanRework` и planner; вернёт `spec` → run встанет в `blocked`;
вернёт `impossible` → уйдёт в `replanning`. SPEC говорит, что локал использует
`needs-exploration` **вместо** этих трёх, но парсер этого не обеспечивает, а
промпт — не гарантия. Это не «невалидный BLOCKED» (JSON валиден), поэтому
fail-closed парсера не срабатывает.

**Минимальная правка плана.** Проверять класс по фактически исполненному агенту
(`outcome.result.agent`): локал пропускает только `needs-exploration`; любой
другой класс от локала либо трактуется как `needs-exploration` (эскалация), либо
валит фазу fail-closed. Платный `needs-exploration` → `plan`; старые классы
платного — без изменений. Добавить в `block.test.ts`/`stack.test.ts` кейс
«локал вернул `plan`/`spec`».

### [Major] M5. Frontmatter-модель локала применяется только из workdir-реестра; глобальный агент молча уходит на платную модель

**Где:** `src/v2/registry.ts:241-281` (`loadRegistry(workDir)` читает только
`workDir/.opencode/agents`), `src/v2/model.ts:57-69,94-118` (`roleOf` → запись
реестра; `resolveStepModel`: profile → `registry.get(agent).model` → fallback),
`src/v2/cli.ts:2026-2061` (`registry = loadRegistry(workDir)`, `modelFor`;
`loadAgents` на 2032 не отдаёт модель, а `listAgentRefs` на 1611 отдаёт, но для
stack не используется), `src/v2/stack.ts:1294-1306` (preflight `runStack`).

**Проблема.** `resolveStackAgents` принимает **живой** агент, включая глобальный
(`loadAgents`), и README прямо говорит, что глобальные agent definitions
допустимы. Но `modelFor` ищет модель в **workdir-реестре**. Если
`implementer-local` глобальный (или deus-worktree не содержит закоммиченный
файл), A4 проходит (живой агент есть), а `modelFor` возвращает: профильную
модель, если у агента `role` из пяти ролей; иначе `registry.model` (undefined);
иначе run fallback — платную модель. Локальный шаг исполняется платной моделью,
и «экономия» превращается в ложь; `--max-cost` этого не ловит, потому что
preflight видит тот же fallback. Это прямо противоречит S4/R6 SPEC
(«молчаливого фолбэка нет») и риску #4 плана, который говорит только о
недоступности модели, а не о её резолве. План C5 добавляет файл в deus, но не
фиксирует, что для резолва модели он должен лежать в workdir (а worktree
создаётся из HEAD — незакоммиченный файл туда не попадёт).

Проверено отдельно: если файл **есть в workdir-реестре** и у него нет `role`,
`parseRecord` ставит `role: "worker"` (`registry.ts:198`), `PROFILE_MODELS` не
содержит `worker`, поэтому frontmatter-модель применяется. Если поставить
`role: implementer`, профиль перекроет её платной моделью — решение «role не
задавать» верное. Проблема именно в источнике записи и в глобальном агенте.

**Минимальная правка плана.** Выбрать и зафиксировать источник модели локала:
(а) предпочтительно — брать модель из живого списка (`listAgentRefs` /
`AgentRef.model`) и класть её в `step.model` (или в `StackAgents` как
`implementerLocalModel`); либо (б) требовать workdir-запись и валить A4, если у
неё нет модели/она не локальная. Добавить в `model.test.ts` кейсы: реестр с
`implementer-local.md` без `role` и `model: bonsai/bonsai#xhigh` →
`resolveStepModel(profile:"default")` = bonsai; с `role: implementer` → платный
профиль (документирует, почему role не задаётся); глобальный агент без
workdir-записи → выбранное поведение (fail, не fallback). В README/C5 явно
написать: файл агента должен быть в workdir (закоммичен для worktree-прогона)
либо модель должна приходить из live-списка.

### [Major] M6. Эскалация наследует `gateAttempt` локала и может лишить платного implementer ретрая

**Где:** `src/v2/stack.ts:1408-1535` (`gateAttempt` растёт перед каждой
local/paid-попыткой; `attempt = retryingGate ? gateAttempt+1 : max(1, gateAttempt)`;
лимит на 1522), `1755-1776` (эскалация не сбрасывает счётчик), `PLAN.md` C4
строки 226-229, инвариант строки 50, `SPEC.md` R5 строки 99-101.

**Проблема.** Если локал сначала провалил gate и получил retry (`gateAttempt=2`),
а затем вернул `needs-exploration`, платная попытка стартует с `gateAttempt=2`.
Её первый же провал gate даёт `2 >= maxAttempts` (по умолчанию 2) → `failed`
без платного retry. Платный исполнитель теряет бюджет из-за локального провала;
фактически эскалация «тратит» `maxAttempts`, хотя SPEC R5 говорит обратное.
План этого не замечает: он оговаривает только `cardRework`/`cardPlanRework`.

**Минимальная правка плана.** В чекпоинте эскалации выставить `gateAttempt: 0`
(как в verify-rework, `stack.ts:2077`); платный цикл начинается заново, а
шаговый `attempt` продолжает расти. Добавить тест: локальный gate fail → локал
BLOCKED → платная попытка получает свой gate-retry.

### [Major] M7. `requireChanges` после эскалации сравнивает с post-local fingerprint и может ложно упасть

**Где:** `src/v2/stack.ts:1449-1454` (каждая попытка перезаписывает
`preCardFingerprint` перед вызовом), `1486-1496` (`requireChanges` валит
«step produced no changes» **до** gate), `1752` (`requireChanges:
progress.cardPlanRework === 0`, для escalated-карточки это `true`), `PLAN.md`
«Ошибки и деградация» строки 100-103 и риск #3 строки 306-308.

**Проблема.** Локал может написать валидный частичный или полный diff и затем
заблокироваться. Платная попытка перезаписывает fingerprint на состояние
**после локала**; если платный implementer принимает работу локала и не меняет
файлы, runner валит «produced no changes» до gate и verifier. План же обещает,
что частичный diff остаётся, а «gate и verifier решают». Это прямой ложный
`failed` в основном сценарии S3.

**Минимальная правка плана.** Сохранить pre-local fingerprint для
эскалированной попытки (отдельное поле `preEscalationFingerprint` или не
перезаписывать `preCardFingerprint` на платной попытке) и отдать решение
gate/verifier; либо выключить `requireChanges` для эскалированной карточки,
если локал уже сделал изменения. Добавить тест: локал пишет файл и блокируется,
платный не пишет ничего → gate/verifier решают, «produced no changes» нет.

### [Major] M8. Эскалация размещена в `runChangeStep`/`blocked`, но переход и pending-маркер принадлежат ветке `implementing`

**Где:** `PLAN.md` C4 строки 226-229 («В `runChangeStep` ветка `blocked`:
… persist, рекурсия `implementing`»); `src/v2/stack.ts:1408-1535` (вложенная
функция возвращает `ready|blocked|failed`, не владеет фазой; используется и
`closing` на 2133), `1755-1776` (ветка caller'а), `1952-2103` (verify/next-card).

**Проблема.** `runChangeStep` не может «рекурсией» войти в `implementing` и не
владеет `state.stack`: у него нет outcome `escalated`, а его же вызывает
`closing`, где такой переход не нужен. Если поставить маркер внутри
`runChangeStep`, а caller продолжит свою ветку `blocked`, состояние и момент
записи `escalation pending` становятся неопределёнными. Если не пометить
`outcome.result` (тот же объект, что в `state.steps`) как `failed`, платный
`runChangeStep` увидит `succeeded` + `gateAttempt != 0` и не выполнит платный
вызов, а снова распарсит BLOCKED локала; при этом маппинг по `step.agent`
(уже платному) может увести в `replanning` вместо эскалации. Это и есть
«повторный BLOCKED-цикл», которого опасается SPEC 3.1.

**Минимальная правка плана.** Явно: после `runChangeStep` → `blocked` ветка
`implementing` смотрит на `outcome.result.agent`; если локал и
`needs-exploration`, то `outcome.result.status="failed"`,
`error="escalation pending"`, `cardEscalated=true`,
`state.plan[current].agent=agents.implementer`, `gateAttempt=0` (M6),
`persistRunState`, затем `runStack({...options, resume: state})`. `closing`
сохраняет текущее поведение (любой блокер → `blocked`). Добавить тест, что
`run.json` между эскалацией и платным вызовом содержит `failed +
escalation pending`, а платный вызов ровно один.

### [Major] M9. SYSTEM_INVARIANTS C1/C4/C5/C12 и README противоречат новому маршруту

**Где:** `SYSTEM_INVARIANTS.md:95` (C1: «Stack uses exactly … five»),
`:137` (C4: схема без `kind`), `:170` (C5: «findings return to the same
implementer»), `:179` (C5: «Every paid implement/close attempt … pending retry»),
`:197` (C12: «`impossible|plan` route to replanning, `spec` to blocked»);
`src/v2/README.md:198` («StackPlan … не выбирает агентов сама»), `:522-527`
(«Пять ролей … глобальные agent definitions … локальные копии не обязательны»);
`PLAN.md` C5 строки 264-267 (только «раздел C13»).

**Проблема.** C1 прямо запрещает шестого исполнителя; C5 говорит, что
verify-findings возвращаются тому же implementer, а план отправляет mechanical
rework платному; C12 не знает `needs-exploration`; C4 не знает `kind`; README
говорит, что план не выбирает агентов (теперь выбирает) и что глобальные
агенты допустимы (это ровно ловушка M5). Новая секция C13 не отменяет эти
противоречия; close-фаза проверяет docs delta и увидит расхождение.

**Минимальная правка плана.** В C5 добавить не только C13, но и правки:
C1 — пять ролей остаются, `implementer-local` — опциональный исполнитель, не
роль; C4 — `kind?` в схеме; C5 — один шаг/карточка, несколько попыток;
verify-rework mechanical → платный implementer; pending-маркер эскалации;
локальная попытка тоже хранит fingerprint; C12 — `needs-exploration` от локала
→ эскалация, от платного → `plan`, прочие классы от локала → fail/эскалация;
README — маршрут, установка агента и резолв модели; ARCHITECTURE — строка
`stack.ts` и абзац о локальном исполнителе.

### [Minor] m1. A4 в `planning` — до `writePlanFiles`, и инвариант сформулирован неверно

**Где:** `src/v2/stack.ts:1584-1593` (`writePlanFiles` и `state.plan` идут сразу
после `parseStackPlan`), `PLAN.md` design brief строка 56 («план не меняется до
review pass»), C4 строка 222.

**Проблема.** В `replanning` запись действительно только в pass-ветке, и старый
hash валиден (это подтверждено). В `planning` запись идёт до reviewer; фраза
«план не меняется до review pass» для planning ложна. Если A4 поставить после
`writePlanFiles`, старый `PLAN.md`/`plan.json` будут перезаписаны до `failed`,
что нарушает проверку «PLAN.md не перезаписан».

**Правка.** Написать явно: A4 в `planning` — **до** `writePlanFiles` и
`planSteps`; инвариант переформулировать как «старый принятый план не
перезаписывается до A4/review pass». Тест: старый PLAN.md/hash после A4-fail
не изменились.

### [Minor] m2. Тестовые пробелы: legacy-rework, модель, gate-бюджет, no-op после эскалации

**Где:** `src/__tests__/v2/stack.test.ts:77-93` (`FakeExecutor` достаточно для
A1–A4 и resume), `PLAN.md` C4 строки 234-249.

**Проблема.** `FakeExecutor` умеет всё нужное, но план не перечисляет тесты на:
(1) legacy-план + card-rework с добавленным `kind` (M1); (2) резолв модели
локала через `modelFor`/`resolveStepModel` (M5); (3) локальный gate fail →
эскалация → платный retry (M6); (4) локал пишет diff и блокируется, платный не
пишет (M7); (5) старый PLAN.md/hash после A4-fail в replanning (сейчас код
безопасен, но тест нужен как evidence A4). Без них A1–A4 зелёные, а дыры
остаются.

**Правка.** Добавить эти пять тестов в C4/C5 (последний можно в C5).

### [Minor] m3. BLOCKED-отчёт локала не передаётся платному implementer

**Где:** `src/v2/stack.ts:1755-1776`, `buildStackImplementPrompt` 466-504.

**Проблема.** Локал возвращает `evidence`/`conflict`/`minimal_fix`, но
эскалация передаёт платному только ту же карточку; `reworkFeedback` остаётся
`undefined`. Платный повторяет тупик локала. Это не ломает переход, но
обесценивает машинный контракт.

**Правка.** Передавать блок в промпт платной попытки (как gate feedback) или
хранить в `StackCardProgress` поле `escalationFeedback`. Добавить проверку, что
платный input содержит evidence локала.

### [Minor] m4. Референс `implementer-local.md` велит отмечать карточку в PLAN.md

**Где:** `gemini-skills/opencode/agents/implementer-local.md` шаг 6
(«Отметь карточку выполненной в PLAN.md»), `PLAN.md` C5 строки 260-263, деус
контракт `src/v2/stack.ts:499` («Не меняй SPEC.md, PLAN.md и plan.json»).

**Проблема.** C5 говорит «по контракту из gemini-skills». Если автор файла
скопирует шаг 6, локал отредактирует PLAN.md → `assertStackDocumentsUnchanged`
даст `PLAN.md hash changed` → run упадёт. Это ровно тот класс ошибки, который
feature должна исключать.

**Правка.** В C5 явно: удалить шаг «отметить карточку в PLAN.md» и любые
указания править SPEC/PLAN; использовать `kind: mechanical` в JSON карточки /
`- Тип:` в PLAN.md и JSON-блок `needs-exploration`; зафиксировать это в
промпте агента.

### [Minor] m5. `assertCardProgress` и `hasProgress` не учитывают `cardEscalated`

**Где:** `src/v2/stack.ts:249-266` (`assertCardProgress`),
`321-331` (`hasProgress` для `implementing`), `PLAN.md` C4 строка 221.

**Проблема.** Если в checkpoint есть только `cardEscalated` (или он невалиден:
строка, `1`), `hasProgress` не увидит прогресс и `assertCardProgress` не
вызовется; `cardEscalated` пройдёт в маршрут как truthy. Legacy-отсутствие
должно читаться как `false`, но невалидное значение — нет.

**Правка.** Добавить `cardEscalated` в `hasProgress` и в
`assertCardProgress` (`undefined` или boolean; иначе ошибка). Тест на
`cardEscalated: "yes"` → invalid checkpoint.

### [Minor] m6. `StackAgents` с `implementerLocal: undefined` и регистр live-имени

**Где:** `src/v2/roles.ts:30-48` (возврат), `src/__tests__/v2/roles.test.ts:49-56`
(`deepEqual` на пять ролей), `src/v2/registry.ts:241-281` (ключи — имена
файлов), `PLAN.md` C2 строки 145-163.

**Проблема.** Если возвращать `{...resolved, implementerLocal: undefined}`,
существующий `deepEqual` может не совпасть (зависит от версии assert);
плюс live-агент ищется без учёта регистра, а реестр моделей — с учётом. Агент
`Implementer-Local` найдётся, но его модель — нет (уйдёт в fallback).

**Правка.** Не добавлять ключ при отсутствии локала; в тесте явно проверить
форму. Для регистра: либо нормализовать ключ реестра, либо документировать
требование точного имени файла (входит в M5).

### [Minor] m7. Тест legacy-рендера тавтологичен

**Где:** `src/__tests__/v2/stack-plan.test.ts:84-99` (сравнение с
`renderStackPlanMarkdown(parsed)` тем же объектом), `PLAN.md` C1 строка 125.

**Проблема.** Такой тест не доказывает «старый PLAN.md байт-в-байт»: изменение
рендера для legacy-полей пройдёт незамеченным. Для hash-инварианта A5 нужен
золотой fixture: старый `plan.json` + старый `PLAN.md` + его SHA-256, и
`readCheckedPlan` на этом fixture.

**Правка.** Добавить golden fixture в `stack.test.ts` (A5) или
`stack-plan.test.ts`; сравнивать точные bytes/hash, а не результат того же
рендера.

### [Minor] m8. Агент в deus не попадёт в worktree до коммита

**Где:** `src/v2/worktree.ts:127-142` (`git worktree add … HEAD`),
`PLAN.md` C5 строки 278-283 (smoke).

**Проблема.** C5 добавляет `.opencode/agents/implementer-local.md`, но worktree
создаётся из HEAD. Пока файл не закоммичен, live-прогон deus на себе с
worktree не увидит агента (A4 упадёт) либо увидит глобального агента без
workdir-модели (M5). C5 говорит «если локальный сервер поднят, smoke», не
оговаривая это.

**Правка.** В C5: smoke выполнять после коммита агента или с `--no-worktree`;
либо явно указать, что smoke — ограничение, а не evidence A1.

### [Minor] m9. Промпт локала должен параметризоваться исполнителем

**Где:** `src/v2/stack.ts:466-504` (`buildStackImplementPrompt` не знает
агента), `PLAN.md` C3 строки 187-192 («правило … только локал»), C4 строка 229.

**Проблема.** Функция одна для локала и платного; `card.kind` не равен
исполнителю (платная эскалация mechanical-карточки — тот же `kind`). Если
правило `needs-exploration` добавить безусловно или по `card.kind`, платный
implementer получит локальный контракт; runner смаппит его в `plan` и потратит
planner/reviewer. План говорит «только локал», но не добавляет параметр.

**Правка.** Передавать в `buildStackImplementPrompt` фактического исполнителя
(`local: boolean` или `agent`) и включать правило только для
`implementer-local`; тест на платный промпт без `needs-exploration`.

## Что проверено и подтверждено

- **Optional `kind` сохраняет legacy-рендер.** `validateStackPlan`
  (`stack-plan.ts:94-114`) не добавляет поле, `renderStackPlanMarkdown`
  (`:142-162`) печатает `- Тип:` только при наличии; `readCheckedPlan`
  (`stack.ts:744-774`) сравнивает markdown с рендером. Для чистого чтения
  старого плана hash не меняется. Дыра — только legacy card-rework (M1).
- **A4 в `replanning` не перезаписывает PLAN.md.** `writePlanFiles` в
  `replanning` вызывается только после targeted reviewer `pass`
  (`stack.ts:1928-1949`); при A4-fail старый `plan.json`/`PLAN.md` и его hash
  остаются валидными. В `planning` нужна явная позиция до записи (m1).
- **`bonsai/bonsai` в `FREE_MODELS` достаточно для pricing.** `withoutVariant`
  срезает `#xhigh` (`pricing.ts:31-33`), `isFreeModel`/`hasModelPrice` видят
  модель, `estimateCost` возвращает 0, `resolveCost` — `cost:0, costKnown:true`,
  `preflightCostCap` не падает, `isStepCostKnown`/`totalCost`/`isRunCostKnown`
  принимают. Это не решает резолв модели (M5).
- **`STACK_ROLES`/`assertStackRole` не ломаются.** `resolveStackAgents`
  добавляет optional-поле после цикла пяти ролей; `STACK_ROLES` остаётся
  пятью, `assertStackRole` к локалу не применяется. `StackCore.agents` можно
  расширить, `assertStackState` валидирует пять обязательных и (по плану)
  опциональную строку.
- **Frontmatter-модель применяется без `role`.** `parseRecord` без `role`
  ставит `worker` (`registry.ts:198`), `PROFILE_MODELS` не содержит `worker`,
  `resolveStepModel` доходит до `registry.get(agent).model`
  (`model.ts:57-69,94-118`). С `role: implementer` профиль перекрыл бы модель
  платной — решение «role не задавать» верное. Условие — запись в
  workdir-реестре (M5).
- **`--model` переопределяет всё.** `resolveStepModel` ставит explicit-модель
  первым приоритетом; это существующее поведение и SPEC R6 его принимает.
  Локальный агент в этом случае исполняется на явной модели; это надо
  документировать, но это не дефект плана.
- **BLOCKED JSON — один парсер.** `parseImplementerBlock` (`block.ts:35-74`)
  строгий, fail-closed; `needs-exploration` — одно новое значение union, второй
  текстовый формат не нужен. Проблема не в парсере, а в проверке класса по
  агенту (M4) и в промпте (m9).
- **Переход `implementing(local) → implementing(paid)` переиспользует
  существующий outcome `blocked`.** Шаг `implement-<card>` стабилен,
  `state.steps` переиспользуется, `attempt`/`priorCost` растут; pending-маркер
  в `state.steps` предотвращает повторный парсинг BLOCKED, если результат
  помечен `failed` до рекурсии. Точный владелец перехода — M8; бюджет gate —
  M6; no-op diff — M7.
- **`cardEscalated` сбрасывается в названных планом точках.** Next-card
  (`stack.ts:2087-2103`) и pass-ветка `replanning` (`:1934-1946`) — правильные
  места; verify-rework сохраняет флаг (там и так `cardRework=1` → платный), а
  `closing` всегда платный. Запрещённое состояние `cardEscalated=true` +
  локальный маршрут не возникает, если `agentFor` проверяет флаг первым и
  `state.plan` пишется тем же `persistRunState`.
- **`state.plan` как персистентный маршрут технически возможен.**
  `PlanStep.agent` уже есть, `run.md` рендерит план и агентов, CLI-preflight
  использует `state.plan` на resume. Не хватает выбора источника правды (M2) и
  проверки на resume (M3).
- **`FakeExecutor` достаточен для A1–A4 и resume.** Он пишет `input.step.id` и
  `input.step.agent`, поведение можно ветвить по агенту, run state
  перезагружается между вызовами (`stack.test.ts:77-93, 406-445, 1311-1388`).
  Не хватает только тестов из m2.
- **Scope и non-goals.** `team.ts`/`board.ts`/`swarm.ts`/legacy не меняются;
  `pricing.ts` — требование R5; `cli.ts` для маршрута не обязателен (кроме
  возможного источника модели, M5). Новых зависимостей и сетевых входов нет.

## Свод

- `[Critical]`: нет.
- `[Major]`: 9 (M1–M9). Все — реальные пути выполнения, не стиль.
- `[Minor]`: 9 (m1–m9), из них m2/m7 — тестовое evidence, m4/m8 — operational
  traps.

План не готов к реализации: M1–M9 надо закрыть правками `PLAN.md`/`SPEC.md`
до кода, а M1/M2/M4/M5/M7/M8 — ещё и тестами, иначе зелёный suite не докажет
заявленные A3/A5.

**План требует правок.**
