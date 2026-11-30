# PLAN: implementer split — механические карточки на локальной модели

> Задача: `SPEC.md` (2026-12-01), статус `active`
> Порядок: строго C1 → C5, код после независимого review плана
> Review: **fail**, M1–M9 надо закрыть правками до кода
> Отчёт: `tasks/2026-12-01-implementer-split/plan-review-report.md`

## Design brief

### Состояние

`StackState` остаётся дискриминированным union в `run.json`; единственный
писатель — `runStack`. Новая фаза не добавляется. Меняется маршрут внутри
`implementing` и добавляется одно поле в `StackCardProgress`:

```
cardEscalated?: boolean   // legacy / отсутствие = false
```

```
implementing(local) --BLOCKED needs-exploration--> implementing(paid)
    cardEscalated=true, plan step этой карточки переписан на implementer

implementing(paid)  --BLOCKED impossible|plan--> replanning      (существующая ветка)
implementing(paid)  --BLOCKED spec-------------> blocked         (существующая ветка)
verifying --changes_requested + code-----------> implementing(paid), cardRework=1
replanning --targeted review pass--------------> implementing
    cardEscalated=false, state.plan пересобран из нового kind
verify pass ----------------------------------> следующая карточка, cardEscalated=false
```

Маршрут — чистая функция от чекпоинта:

```
agentFor(card, progress, agents) =
  progress.cardEscalated || progress.cardRework > 0 ? agents.implementer
  : card.kind === "mechanical"                    ? agents.implementerLocal
  : agents.implementer
```

`state.plan` (уже персистится) хранит фактический маршрут карточки; эскалация и
verify-rework обновляют его запись в том же `persistRunState`, что и progress.
Resume читает `state.plan[currentCard]`, а не CLI-опции.

### Инварианты и где проверяются

| Инвариант | Проверка |
|---|---|
| `kind` отсутствует → карточка exploratory, старый `PLAN.md` байт-в-байт | `validateStackPlan` не добавляет поле; render печатает `Тип:` только при наличии; тест roundtrip |
| `mechanical` без `implementer-local` не доходит до reviewer | `assertMechanicalAgents` в `planning` и `replanning`, exit `failed` |
| эскалация не тратит `cardRework`/`cardPlanRework` | `cardEscalated` отдельно; тест перехода |
| эскалация переживает падение и не повторяет локала | pending-маркер `escalation pending` + `cardEscalated` в чекпоинте; resume-тест |
| `needs-exploration` от платного = plan-дефект | маппинг по `step.agent` в `runChangeStep`; тест |
| verify fail на `mechanical` → только платный rework | `cardRework > 0` в `agentFor`; тест |
| локальная модель не ломает `--max-cost` | `bonsai/bonsai` в `FREE_MODELS`; тест pricing |
| невалидный `BLOCKED` валит фазу | `parseImplementerBlock` без изменений в строгости; тест |
| план не меняется до review pass | `writePlanFiles` только в ветке pass; существующие тесты |

### Границы

- `stack-plan.ts` — схема, парсер и рендер; без маршрутизации.
- `roles.ts` — только резолв пяти ролей + optional local; без I/O.
- `block.ts` — чистый парсер, одно новое значение union.
- `stack.ts` — единственный писатель состояния, маршрут, эскалация, A4.
- `pricing.ts` — одна строка `FREE_MODELS`.
- `cli.ts` — не меняется: `resolveStackAgents` вызывается уже сейчас.
- `team.ts`, `board.ts`, `swarm.ts`, legacy `build/fix/audit`, `pipeline.ts`
  не меняются.

### Альтернативы

| Решение | Альтернатива | Почему выбрано |
|---|---|---|
| JSON `defect: needs-exploration` | текст `BLOCKED: needs-exploration` | один парсер и один fail-closed контракт; второй формат — лишняя поверхность |
| `kind?` опционален в типе | нормализация в `exploratory` + legacy-render | нормализация ломает `readCheckedPlan` у активных прогонов; A5 требует resume |
| явный `cardEscalated` | выводить из `state.steps` | шаг может быть перезаписан; флаг — одна явная точка правды |
| A4 сразу после парсинга | после review pass | конфигурационная ошибка не лечится planner'ом; не платим reviewer |
| модель в frontmatter агента | хардкод в runner | модель — свойство агента; `--model` остаётся глобальным override |

Условия, при которых выбор перестанет быть верным: появится несколько разных
локальных исполнителей (тогда нужен `agent` в карточке, а не `kind`); или
локальный провайдер начнёт отдавать реальную стоимость (тогда `FREE_MODELS`
надо заменить на цену).

### Бюджет сложности

- Не добавляем: новую фазу, второй BLOCKED-парсер, board-статусы, автоопределение
  mechanical, отдельный модуль состояния, кэш agent-резолва.
- `planSteps` получает второй аргумент вместо `string`; сигнатура остаётся одной
  функцией без нового слоя.
- `runChangeStep` не растёт новым циклом: эскалация обрабатывается в ветке
  `blocked` и переиспользует существующий переход в `implementing`.

### Ошибки и деградация

- Нет `implementer-local` при `mechanical` → `failed` с id карточки, до reviewer.
- Невалидный `kind` / невалидный BLOCKED → `failed`, fail-closed.
- Прерванный прогон → `interrupted`; pending-маркер не даёт считать карточку
  выполненной.
- Локальный провайдер недоступен → обычный `failed` сессии, не A4.
- Частичный diff локала остаётся в worktree: платный implementer получает его
  как стартовое состояние, gate и verifier решают. Откат — существующий
  `git`-based apply/resume, отдельный reset не вводим.

## C1. Схема карточки: `kind`

**Зачем?** Planner должен явно размечать, где решение уже принято, чтобы runner
мог отдать карточку дешёвому исполнителю.

**Что?**
- `StackPlanCard.kind?: "mechanical" | "exploratory"`.
- Отсутствие `kind` — валидная legacy-карточка; маршрут по умолчанию
  exploratory.
- Неизвестное значение — ошибка парсинга.
- `PLAN.md` печатает `- Тип: <kind>` только у карточек с меткой, поэтому старый
  файл и его hash не меняются.
- Planner-промпт (обычный и card-rework) требует `kind` в каждой карточке.

**Как?**
1. `src/v2/stack-plan.ts`: тип `StackPlanKind`, поле в `StackPlanCard`,
   валидация в `validateStackPlan` (`undefined` не добавляется).
2. `renderStackPlanMarkdown`: строка `- Тип: ${kind}` после `- ID:` при наличии.
3. `buildStackPlannerPrompt` и `buildStackCardPlanPrompt` в `stack.ts`: поле в
   JSON-примере и правило «mechanical только если файлы, образец и проверка уже
   известны; иначе exploratory».
4. `src/__tests__/v2/stack-plan.test.ts`: legacy без kind, roundtrip, рендер,
   неизвестный kind.

**Зависимости:** нет. C4 использует `kind`.

**Как проверить?**
- `node --import tsx --test src/__tests__/v2/stack-plan.test.ts`
- Ожидаемо: старый JSON и `PLAN.md` дают идентичный рендер; `mechanical`
  появляется в markdown и меняет bytes/hash; `kind: "fast"` отклоняется.

**Откат:** убрать поле и строку рендера; остальные карточки не зависят от
внутренностей, только от значения `kind`.

## C2. Резолв агентов и стоимость локала

**Зачем?** `implementer-local` — опциональный шестой агент, которого может не
быть; его отсутствие не должно ломать проекты без mechanical-карточек. Локальная
модель не должна валить `--max-cost`.

**Что?**
- `StackAgents = Record<StackRole, string> & { implementerLocal?: string }`.
- `resolveStackAgents` подхватывает живой агент `implementer-local` (регистр не
  важен) и не требует у него `role` из пяти stack-ролей.
- Чекпоинт `agents` читает optional-поле; legacy-чекпоинт без него валиден.
- `bonsai/bonsai` добавлен в `FREE_MODELS`, чтобы `--max-cost` видел нулевую
  стоимость.
- Preflight стека при наличии локала включает его модель.

**Как?**
1. `src/v2/roles.ts`: тип `StackAgents`, возвращаемый тип
   `resolveStackAgents`; поиск `implementer-local` после пяти ролей, без
   `assertStackRole`.
2. `src/v2/stack.ts`: `StackCore.agents`, `RunStackOptions.agents` →
   `StackAgents`; валидация чекпоинта разрешает optional строку; preflight
   добавляет шаг `{ id: "implement-local", agent: implementerLocal }`, если агент
   есть.
3. `src/v2/pricing.ts`: `"bonsai/bonsai"` в `FREE_MODELS`.
4. `src/__tests__/v2/roles.test.ts`, `pricing.test.ts`, `stack.test.ts`: резолв с
   локалом и без, legacy-чекпоинт, free-модель.

**Зависимости:** нет; C4 использует `StackAgents`.

**Как проверить?**
- `node --import tsx --test src/__tests__/v2/roles.test.ts src/__tests__/v2/pricing.test.ts`
- Ожидаемо: пять ролей без локала резолвятся; с локалом появляется
  `implementerLocal`; отсутствие одной из пяти ролей по-прежнему ошибка.

**Откат:** вернуть `Record<StackRole, string>` и убрать free-модель; код C4
зависит от типа, поэтому откат C2 требует отката C4.

## C3. BLOCKED `needs-exploration` и промпты

**Зачем?** Локал не умеет диагностировать план, но должен уметь машинно
остановиться, не притворяясь, что карточка выполнена.

**Что?**
- `ImplementerBlockDefect` получает `"needs-exploration"`.
- Парсер принимает новое значение, сохраняя fail-closed на остальном.
- Платный `implementer` получает правило: этот класс не возвращать; если вернул —
  runner трактует как `plan`.
- `implementer-local` получает отдельный промпт с JSON-примером
  `needs-exploration`.

**Как?**
1. `src/v2/block.ts`: расширить union; остальная валидация без изменений.
2. `src/v2/stack.ts`: в `buildStackImplementPrompt` добавить правило про
   `needs-exploration` (только локал); в текст card-rework не добавлять.
3. `src/__tests__/v2/block.test.ts`: валидный needs-exploration, невалидный
   defect, отсутствующий evidence.

**Зависимости:** нет. C4 использует значение.

**Как проверить?**
- `node --import tsx --test src/__tests__/v2/block.test.ts`
- Ожидаемо: `{"status":"blocked","defect":"needs-exploration",...}` парсится;
  `defect:"fast"` и пустой evidence падают.

**Откат:** убрать значение из union и промпта; C4-маппинг удаляется вместе с ним.

## C4. Маршрутизация, A4 и эскалация

**Зачем?** Runner должен сам выбрать исполнителя по метке, не платить дважды за
одну карточку и не терять маршрут при resume.

**Что?**
- `planSteps(plan, agents)` пишет agent каждой карточки.
- `assertMechanicalAgents(plan, agents)` валит `planning`/`replanning` до review.
- `agentFor` + `cardEscalated` + pending-маркер реализуют S3.
- Verify fail на mechanical уходит платному implementer.
- `needs-exploration` от платного → `plan` (replanning).

**Как?**
1. `src/v2/stack.ts`:
   - `planSteps(plan, agents: StackAgents)`.
   - `cardEscalated?: boolean` в `StackCardProgress`; `cardProgress()` даёт
     `false` для legacy.
   - `assertCardProgress` принимает boolean.
   - `assertMechanicalAgents`; вызов после `parseStackPlan` в `planning` и после
     `parseCardPlanResponse` в `replanning` (до reviewer).
   - `agentFor(card, progress, agents)`; в `implementing` шаг строится с этим
     агентом; `state.plan[currentCard].agent` синхронизируется.
   - В `runChangeStep` ветка `blocked`: `needs-exploration` + локальный агент →
     `result.status="failed"`, `result.error="escalation pending"`,
     `cardEscalated=true`, запись в `state.plan`, persist, рекурсия
     `implementing`. `needs-exploration` + платный агент → как `plan`.
   - `verify changes_requested + code`: перед переходом в `implementing`
     выставить `state.plan[currentCard].agent = agents.implementer`.
   - Сброс `cardEscalated` при переходе на следующую карточку и в pass-ветке
     `replanning`.
2. `src/__tests__/v2/stack.test.ts`: фикстура с `implementer-local`, сценарии
   A1–A4, resume эскалации, verify-rework, legacy-план.

**Зависимости:** C1 (`kind`), C2 (`StackAgents`), C3 (`needs-exploration`).

**Как проверить?**
- `node --import tsx --test src/__tests__/v2/stack.test.ts`
- Ожидаемо:
  - mechanical → вызов `implementer-local`, exploratory/без kind → `implementer`;
  - BLOCKED needs-exploration → ровно один платный вызов, `cardRework=0`,
    `cardPlanRework=0`, артефакт содержит обоих агентов;
  - падение после эскалации → resume не вызывает локала повторно;
  - BLOCKED needs-exploration от платного → `replanning`;
  - verify fail на mechanical → rework платным;
  - mechanical без локала → `failed` до reviewer, `PLAN.md` не перезаписан;
  - legacy-чекпоинт без `cardEscalated`/`kind` → всё на платном, без падений.

**Откат:** вернуть `planSteps(plan, string)`, убрать `cardEscalated` и ветку
эскалации; поля `kind`/`needs-exploration` можно оставить неиспользуемыми.

## C5. Локальный агент, документация и полная верификация

**Зачем?** Фича бесполезна, пока в проекте нет агента, которого можно вызвать;
доки и инварианты должны объяснять новый маршрут.

**Что?**
- `.opencode/agents/implementer-local.md` в deus: `kind: mechanical`, запрет
  править SPEC/PLAN, JSON `needs-exploration`, модель `bonsai/bonsai#xhigh`.
- `role` не задаётся, чтобы default model profile не подменил frontmatter-модель
  на платную.
- `SYSTEM_INVARIANTS.md` — раздел C13.
- `src/v2/README.md` — маршрут, эскалация, A4.
- `ARCHITECTURE.md` — `kind` и локальный исполнитель в строке `stack.ts`.
- `.context/next-steps-deus.md` и `Project-Systems/INDEX.md` — статус задачи.

**Как?**
1. Создать `.opencode/agents/implementer-local.md` по контракту из
   `gemini-skills`, но с JSON-блоком вместо текстового.
2. Обновить доки (кратко, без новых файлов).
3. Прогнать typecheck, полный suite, `git diff --check`; записать evidence в
   `.context/code-verification-report-implementer-split.md`.

**Зависимости:** C1–C4.

**Как проверить?**
- `npm run typecheck` — exit 0.
- `npm test -- --test-reporter=dot` — все тесты, fail 0.
- `git diff --check` — exit 0.
- `opencode models | grep bonsai` подтверждает `bonsai/bonsai`; если локальный
  сервер поднят, отдельный smoke, иначе зафиксировать ограничение.

**Откат:** удалить файл агента и вернуть доки; код C1–C4 остаётся рабочим, но
mechanical-карточки будут падать по A4 — это ожидаемо.

## Матрица проверок по фазам

| После | Команда | Ожидание |
|---|---|---|
| C1 | `node --import tsx --test src/__tests__/v2/stack-plan.test.ts` | legacy-рендер идентичен, kind валидируется |
| C2 | `node --import tsx --test src/__tests__/v2/roles.test.ts src/__tests__/v2/pricing.test.ts` | optional local, free-модель |
| C3 | `node --import tsx --test src/__tests__/v2/block.test.ts` | новый класс, fail-closed |
| C4 | `node --import tsx --test src/__tests__/v2/stack.test.ts` | A1–A4 + resume + rework |
| C5 | `npm run typecheck && npm test -- --test-reporter=dot` | 0 ошибок, fail 0 |

## Риски плана

1. **Двойной расход при resume эскалации.** Если pending-маркер не записать до
   платного вызова, падение снова запустит локала или посчитает карточку
   выполненной. Снимается тем же приёмом, что gate retry: `failed` +
   `escalation pending` в чекпоинте.
2. **Ломающий hash для активных прогонов.** Снимается optional `kind` и условной
   строкой `Тип:`; тест `readCheckedPlan` на legacy-плане обязателен.
3. **Локал пишет частичный diff.** Платный исполнитель стартует поверх него;
   gate/verifier это ловят. Отдельный reset worktree не вводим — это дороже и
   конфликтует с resume.
4. **Модель локала недоступна.** Это runtime-ошибка сессии; A4 её не ловит.
   Отдельный preflight модели не добавляем, чтобы не дублировать provider.
5. **Planner ставит `mechanical` слишком оптимистично.** Первый verify fail
   автоматически возвращает карточку платному; это ограничивает ущерб одним
   локальным прогоном.
