# SPEC: Implementer split — локальная модель на механические карточки

> Task: 2026-12-01-implementer-split
> Status: active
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

### S4. Проект без локального агента

1. План содержит `kind: mechanical`, но агента `implementer-local` нет.
2. Runner останавливается с внятной ошибкой на этапе принятия плана.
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

### R2. Резолв агентов

- `resolveStackAgents` возвращает `StackAgents`: прежний
  `Record<StackRole, string>` плюс опциональный `implementerLocal`.
- `implementer-local` подхватывается, если живой агент с таким именем есть.
- Отсутствие агента не ломает проекты, где нет механических карточек.

### R3. Маршрутизация

- `planSteps(plan, agents)` выбирает агента по `card.kind` и пишет его в
  `state.plan`, который персистится в чекпоинте.
- Resume берёт агента из сохранённого `state.plan`, а не пересчитывает маршрут
  из CLI-опций: эскалация или смена `kind` не должны теряться после падения.
- Карточка, пересмотренная `planner` после блокера, маршрутизируется заново по
  новому `kind`.
- Провал verify по карточке `mechanical` — сигнал, что она не была механической:
  rework после verify fail исполняет платный `implementer`, а не локал.

### R4. Контракт локала

- Локал использует тот же строгий JSON-контракт `BLOCKED`, что и платный
  `implementer`, но с новым классом `defect: "needs-exploration"` вместо
  `impossible|plan|spec`. Текстовый `BLOCKED: needs-exploration` не парсится —
  второго формата и второго парсера нет.
- Runner трактует этот класс как эскалацию, а не как дефект плана.
- Платный `implementer` такого класса не возвращает; если вернул — это
  `plan-defect` (уходит в `replanning`).
- Невалидный `BLOCKED` от локала валит фазу, как и раньше (fail-closed).

### R5. Права и бюджет

- `implementer-local` получает те же права на запись, что и `implementer`
  (`stackPermissions` для роли `implementer`).
- Эскалация не увеличивает `cardRework`, `cardPlanRework` и
  `team-max-attempts`. Шаговый `attempt` растёт, потому что это счётчик
  исполнений шага, а не бюджет карточки.
- Локальная модель считается нулевой стоимости в pricing (`bonsai/bonsai` →
  `FREE_MODELS`). Иначе `--max-cost` валит каждый локальный шаг как unknown cost,
  хотя реального счёта нет.
- В отчёте прогона видно, каким агентом и моделью исполнена карточка (сейчас
  это уже пишется в card artifacts).

### R6. Агент в проекте

- В `deus` добавляется `.opencode/agents/implementer-local.md` с контрактом из
  `gemini-skills`: только `kind: mechanical`, `BLOCKED: needs-exploration` в
  JSON-форме, без правок SPEC/PLAN.
- Модель локала задаётся в frontmatter агента (`bonsai/bonsai#xhigh`), а не
  хардкодится в runner. Явный `--model` по-прежнему переопределяет все шаги —
  это существующее поведение model policy.

### 3.1 Состояние и переходы

`StackCardProgress` получает `cardEscalated?: boolean`; legacy-чекпоинт без поля
читается как `false`. Маршрут одной функции:

```
agent(card) =
  cardEscalated || cardRework > 0 ? implementer
  : card.kind === "mechanical" ? implementer-local
  : implementer
```

```
implementing(local) --BLOCKED needs-exploration--> implementing(paid), cardEscalated=true
implementing(paid)  --BLOCKED impossible|plan--> replanning
implementing(paid)  --BLOCKED spec--> blocked
verifying --changes_requested+code--> implementing(paid), cardRework=1
replanning --targeted review pass--> implementing(cardEscalated=false, маршрут по новому kind)
next card --> cardEscalated=false
```

- Перед платным вызовом шаг помечается `failed` с `escalation pending` и
  чекпоинтится: падение между чекпоинтом и сессией не должно считать карточку
  выполненной или снова запускать локала.
- `state.plan` — персистентный маршрут: эскалация обновляет запись этой карточки
  в том же чекпоинте, что и `cardEscalated`.
- Единственный писатель состояния — `runStack`; отдельного модуля состояния нет.
- Запрещённое состояние: `cardEscalated=true` и одновременно маршрут на локала.

## 4. Критерии приёмки

| ID | Критерий | Evidence |
|---|---|---|
| A1 | Карточка `mechanical` исполняется `implementer-local` | stack-run в фикстуре, `card-01-*.md` содержит агента |
| A2 | Карточка `exploratory` и карточка без `kind` идут в `implementer` | тот же прогон, второй card artifact |
| A3 | `needs-exploration` эскалирует один раз, не тратит rework и переживает resume | unit-тест на переход состояния + resume |
| A4 | План с `mechanical` без агента `implementer-local` падает с понятной ошибкой сразу после парсинга плана, до reviewer | unit-тест `planning`/`replanning`, exit `failed` |
| A5 | Старый `plan.json`/`PLAN.md` без `kind` читается и резюмится байт-в-байт | unit-тест парсера + `readCheckedPlan` |
| A6 | `npm run typecheck` и `npm test` зелёные | вывод команд |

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
