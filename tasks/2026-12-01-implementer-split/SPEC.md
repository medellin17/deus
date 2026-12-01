# SPEC: Implementer split — локальная модель на механические карточки

> Task: 2026-12-01-implementer-split
> Status: implemented
> Дата: 2026-12-01
> Проект: deus V2 runner (`src/v2`)
> Референс: `gemini-skills` — `opencode/agents/implementer-local.md`,
> `opencode/agents/implementer.md`, `opencode/agents/orchestrator.md`

## 1. Проблема

В stack pipeline все карточки исполняет один агент `implementer`. Это значит,
что дешёвая локальная модель не может взять на себя механическую работу, даже
когда план уже всё решил: известны файлы, есть образец, проверка сформулирована.
Платить за такую работу основной моделью незачем, но и отдавать локалу карточки,
где нужно разбираться (неизвестный API, перебор вариантов, отладка), нельзя —
она упрётся и сожжёт время.

Нужен явный выбор исполнителя на уровне карточки, без угадывания по тексту
задачи и без изменения пяти ролей stack.

## 2. Сценарии

### S1. Механическая карточка

1. Planner размечает карточку `kind: mechanical`.
2. Runner исполняет её агентом `implementer-local` (локальная модель).
3. Verifier проверяет результат как обычно.
4. Основная модель на эту карточку не тратится.

### S2. Разведка

1. Карточка `kind: exploratory` (или метки нет).
2. Runner исполняет её платным `implementer`.
3. Поведение совпадает с текущим.

### S3. Локал не справился

1. `implementer-local` вернул машинный `BLOCKED` с `defect: "needs-exploration"`.
2. Runner передаёт ту же карточку `implementer` один раз.
3. `cardRework`, `cardPlanRework` и `team-max-attempts` не расходуются.
4. Второй блокер уже от платного исполнителя идёт по существующим веткам.

### S4. Проект без локального агента или модели

1. План содержит `kind: mechanical`, но агента `implementer-local` нет или у него
   нет модели (а `--model` не задан).
2. Runner останавливается с внятной ошибкой до reviewer и до сессии.
3. Молчаливого фолбэка на платную модель нет: иначе «экономия» превращается в
   ложь в отчёте.

## 3. Требования

### R1. Схема карточки

- `StackPlanCard` получает опциональное поле `kind?: "mechanical" | "exploratory"`.
- Поле опционально именно в типе и парсере: старый `plan.json` без `kind` даёт
  карточку без метки, а маршрутизация читает `card.kind ?? "exploratory"`.
  Это сохраняет байт-в-байт старый `PLAN.md` и не ломает resume (важно:
  `readCheckedPlan` сравнивает файл с `renderStackPlanMarkdown`).
- Planner обязан вернуть `kind` в каждой карточке; это правило промпта, а не
  парсера.
- `renderStackPlanMarkdown` печатает `- Тип: mechanical|exploratory` только если
  поле задано, чтобы метка была видна в `PLAN.md` и участвовала в хеше.
- Неизвестное значение `kind` — ошибка парсера, а не молчаливый exploratory.
- Card-rework: нетронутые карточки сравниваются без учёта `kind` и пишутся в
  новый план из старого объекта, поэтому planner не может добавить им метку.
  Пересматриваемая карточка может изменить `kind`; смена только `kind` допустима
  как переклассификация, но всё равно проходит targeted review и тратит
  `cardPlanRework`.

### R2. Резолв агентов

- `resolveStackAgents` возвращает `StackAgents`: прежний
  `Record<StackRole, string>` плюс `implementerLocal?: string` и
  `implementerLocalModel?: string`.
- `implementer-local` подхватывается, если живой агент с таким именем есть;
  сравнение имён регистронезависимое, сохраняется фактический id.
- Модель локала берётся из живого списка агентов (`AgentRef.model`), а не из
  `workdir/.opencode/agents`: глобальный агент тоже должен получать свою модель.
- Если локала нет, ключи `implementerLocal`/`implementerLocalModel` не
  добавляются. Отсутствие агента не ломает проекты без mechanical-карточек.

### R3. Маршрутизация

- Единственный источник маршрута — чистая функция
  `agentFor(card, progress, agents)`; `state.plan[current].agent` — только
  персистимое зеркало для артефактов, записываемое тем же `persistRunState`.
- Resume пересчитывает маршрут из чекпоинта; если `state.plan` отсутствует или
  расходится, зеркало пересобирается, а не используется как истина.
- Если маршрут требует локала, а `implementerLocal`/`implementerLocalModel` нет —
  `failed` до создания сессии, без молчаливого фолбэка на платную модель.
- Карточка, пересмотренная `planner` после блокера, маршрутизируется заново по
  новому `kind`.
- Провал verify по карточке `mechanical` — сигнал, что она не была механической:
  rework после verify fail исполняет платный `implementer`, а не локал.

### R4. Контракт локала

- Локал использует тот же строгий JSON-контракт `BLOCKED`, что и платный
  `implementer`, но с новым классом `defect: "needs-exploration"` вместо
  `impossible|plan|spec`. Текстовый `BLOCKED: needs-exploration` не парсится —
  второго формата и второго парсера нет.
- Класс проверяется по фактическому исполнителю (`outcome.result.agent`), а не
  по `step.agent` или `card.kind`. Любой `BLOCKED` от локала — эскалация:
  `spec`/`plan`/`impossible` от локала не тратят planner и не останавливают run,
  а сохраняются в feedback для платного исполнителя.
- Платный `implementer` такого класса не возвращает; если вернул — это
  `plan-defect` (уходит в `replanning`).
- Промпт implementer параметризован фактическим исполнителем: правило
  `needs-exploration` печатается только для `implementer-local`.
- Невалидный `BLOCKED` (битый JSON, пустой evidence) валит фазу, как и раньше
  (fail-closed).

### R5. Права и бюджет

- `implementer-local` получает те же права на запись, что и `implementer`
  (`stackPermissions` для роли `implementer`).
- Эскалация не увеличивает `cardRework`, `cardPlanRework` и
  `team-max-attempts`. Шаговый `attempt` растёт, потому что это счётчик
  исполнений шага, а не бюджет карточки.
- Эскалация сбрасывает `gateAttempt` в `0`, чтобы платный исполнитель получил
  собственный gate-retry, и снимает `requireChanges` для этой попытки: локал
  мог уже изменить файлы, и пустой diff платного не должен падать до gate.
- `escalationFeedback` хранит evidence/conflict локала и добавляется в промпт
  платной попытки; сбрасывается при переходе на следующую карточку, после
  plan-rework и при verify-rework.
- Локальная модель считается нулевой стоимости в pricing (`bonsai/bonsai` →
  `FREE_MODELS`). Иначе `--max-cost` валит каждый локальный шаг как unknown cost,
  хотя реального счёта нет.
- В отчёте прогона видно, каким агентом и моделью исполнена карточка (сейчас
  это уже пишется в card artifacts).

### R6. Агент в проекте

- В `deus` добавляется `.opencode/agents/implementer-local.md` с контрактом из
  `gemini-skills`, но без шага «отметить карточку в PLAN.md»: локал не правит
  SPEC/PLAN/plan.json. `BLOCKED` — JSON-форма `needs-exploration`.
- `role` не задаётся: иначе default model profile подменит frontmatter-модель на
  платную.
- Модель локала (`bonsai/bonsai#xhigh`) приходит из живого списка агентов и
  кладётся в `step.model`. Явный `--model` по-прежнему переопределяет все шаги.
  Если модели нет и `--model` не задан — `failed`, а не run-fallback.
- Для worktree-прогона файл агента должен быть закоммичен: worktree создаётся из
  HEAD. Smoke с незакоммиченным файлом не является evidence A1.

### 3.1 Состояние и переходы

`StackCardProgress` получает `cardEscalated?: boolean` и
`escalationFeedback?: string`; legacy-чекпоинт без полей читается как `false` и
`undefined`. Невалидный `cardEscalated` (строка, число) — ошибка чекпоинта.
Маршрут — одна функция:

```
agentFor(card, progress, agents) =
  progress.cardEscalated || progress.cardRework > 0 ? agents.implementer
  : (card.kind ?? "exploratory") === "mechanical" ? agents.implementerLocal
  : agents.implementer
```

```
implementing(local) --BLOCKED (любой класс)--> implementing(paid)
    cardEscalated=true, gateAttempt=0, escalationFeedback=<отчёт локала>
implementing(paid)  --BLOCKED needs-exploration--> replanning (как plan)
implementing(paid)  --BLOCKED impossible|plan--> replanning
implementing(paid)  --BLOCKED spec--> blocked
verifying --changes_requested+code--> implementing(paid), cardRework=1
replanning --targeted review pass--> implementing(cardEscalated=false, маршрут по новому kind)
next card --> cardEscalated=false, escalationFeedback=undefined
```

- Переход эскалации принадлежит ветке `implementing`, а не `runChangeStep`.
  `runChangeStep` возвращает `blocked` с фактическим результатом; caller
  проверяет `outcome.result.agent` и выполняет переход.
- Перед платным вызовом тот же результат помечается `failed` с
  `escalation pending`, чекпоинтится и получает отдельный
  `-escalation-pending` artifact: падение между чекпоинтом и сессией не должно
  считать карточку выполненной или снова запускать локала.
- `state.plan[current].agent` — зеркало `agentFor`, а не источник правды;
  эскалация обновляет его в том же `persistRunState`, что и `cardEscalated`.
- `requireChanges` для эскалированной карточки выключен: локал мог оставить diff,
  и пустой дополнительный diff платного не должен падать до gate/verifier.
- Единственный писатель состояния — `runStack`; отдельного модуля состояния нет.
- Запрещённое состояние: `cardEscalated=true` и одновременно маршрут на локала.

## 4. Критерии приёмки

| ID | Критерий | Evidence |
|---|---|---|
| A1 | Карточка `mechanical` исполняется `implementer-local` | stack-run в фикстуре, `card-01-*.md` содержит агента и его модель |
| A2 | Карточка `exploratory` и карточка без `kind` идут в `implementer` | тот же прогон, второй card artifact |
| A3 | `needs-exploration` эскалирует один раз, не тратит rework, переживает resume и даёт платному свой gate-retry | unit-тесты перехода, resume и локального gate fail |
| A4 | `mechanical` без агента или без модели локала падает с понятной ошибкой до reviewer и до сессии, включая resume-пути | unit-тесты `planning`, `plan_review`, `implementing`, `replanning` |
| A5 | Старый `plan.json`/`PLAN.md` без `kind` читается байт-в-байт, а legacy card-rework не отвергается из-за добавленной метки | golden fixture + тест legacy-ревизии |
| A6 | `npm run typecheck` и `npm test` зелёные | вывод команд |
| A7 | Модель локала берётся из живого списка, а не из workdir-реестра; без модели нет тихого фолбэка | unit-тест `resolveStepModel`/`resolveStackAgents` |

## 5. Non-goals

- Локал на planner, reviewer, verifier, architect.
- Второй текстовый формат `BLOCKED: needs-exploration`.
- Автоопределение «механическая ли карточка» по эвристикам: метку ставит planner.
- Изменение legacy-пайплайнов (`build/fix/audit`), swarm и team-роутов.
- Новые board-статусы: хватает `blocked` + `blocked_reason`.
- Автопереключение модели по стоимости или лимитам.

## 6. Решения по открытым вопросам

1. Имя агента — `implementer-local`: совпадает с референсом и говорит о месте
   исполнения, а не о качестве.
2. Close-карточки в плане нет: фаза `closing` всегда исполняется платным
   `implementer`. Проверка close не зависит от модели.
3. `needs-exploration` на разных карточках эскалируется независимо; счётчик на
   прогон не вводим. Повторная эскалация одной карточки возможна только после
   нового plan-rework и ограничена его лимитом.
