# PLAN: implementer split — механические карточки на локальной модели

> Задача: `SPEC.md` (2026-12-01), статус `implemented`
> Порядок: строго C1 → C5
> Review #1: **fail**, M1–M9 закрыты правками плана
> Review #2: **pass**, открытые пункты — Minor (не блокируют код)
> Отчёты: `tasks/2026-12-01-implementer-split/plan-review-report.md`,
> `tasks/2026-12-01-implementer-split/plan-review-report-2.md`

## Design brief

### Состояние

Новая фаза не добавляется. `StackCardProgress` получает два поля:

```
cardEscalated?: boolean        // legacy = false
escalationFeedback?: string    // legacy = undefined
```

Маршрут — одна чистая функция, она же источник правды:

```
agentFor(card, progress, agents) =
  progress.cardEscalated || progress.cardRework > 0 ? agents.implementer
  : (card.kind ?? "exploratory") === "mechanical" ? agents.implementerLocal
  : agents.implementer
```

`state.plan[current].agent` — персистимое **зеркало** для `run.md` и артефактов,
а не источник маршрута. Оно пишется тем же `persistRunState`, что и progress; при
resume маршрут пересчитывается, а зеркало при расхождении/отсутствии
пересобирается из `readCheckedPlan`.

```
implementing(local) --BLOCKED (любой класс)--> implementing(paid)
    cardEscalated=true, gateAttempt=0, escalationFeedback=<отчёт локала>,
    результат шага = failed "escalation pending"
implementing(paid)  --BLOCKED needs-exploration--> replanning (как plan)
implementing(paid)  --BLOCKED impossible|plan--> replanning
implementing(paid)  --BLOCKED spec--> blocked
verifying --changes_requested+code--> implementing(paid), cardRework=1
replanning --targeted review pass--> implementing
    cardEscalated=false, escalationFeedback=undefined, state.plan пересобран
next card --> cardEscalated=false, escalationFeedback=undefined
```

Переход эскалации выполняет ветка `implementing` после `runChangeStep` →
`blocked`; сам `runChangeStep` фазу не меняет и продолжает обслуживать `closing`,
где любой блокер по-прежнему даёт `blocked`.

### Инварианты и где проверяются

| Инвариант | Проверка |
|---|---|
| `kind` отсутствует → exploratory; старый `PLAN.md` байт-в-байт | `validateStackPlan` не добавляет поле; golden fixture с exact bytes/hash |
| legacy card-rework не падает из-за добавленного `kind` у чужих карточек | `assertSingleCardRevision` сравнивает без `kind`; `mergeSingleCardRevision` берёт чужие карточки из старого плана |
| `mechanical` без агента **или без модели** не доходит до reviewer/сессии | `assertMechanicalAgents` в `planning`, `plan_review`, `implementing`, `replanning` |
| маршрут имеет один источник | `agentFor`; `state.plan` — зеркало; resume-тест с расхождением |
| эскалация не тратит `cardRework`/`cardPlanRework` | отдельные поля; тест перехода |
| эскалация переживает падение и не повторяет локала | `failed: "escalation pending"` + `cardEscalated`; resume-тест |
| любой `BLOCKED` локала — эскалация | проверка по `outcome.result.agent`, тест `plan`/`spec` от локала |
| `needs-exploration` от платного = plan-дефект | маппинг по фактическому агенту; тест |
| платный исполнитель получает свой gate-retry | `gateAttempt=0` при эскалации; тест local gate fail |
| пустой diff после локала не валит карточку | `requireChanges=false` при `cardEscalated`; тест no-op |
| локал не правит PLAN/SPEC | промпт агента + существующий `assertStackDocumentsUnchanged` |
| модель локала не подменяется run-fallback | модель из live-списка в `step.model`; без модели — `failed` |
| невалидный `BLOCKED` валит фазу | строгий парсер; тесты |

### Границы

- `stack-plan.ts` — схема, парсер, рендер.
- `roles.ts` — резолв пяти ролей + optional local id/model.
- `block.ts` — один новый класс union.
- `stack.ts` — единственный писатель, маршрут, A4, эскалация.
- `planner.ts` — `PlanAgent.model?: string` (источник модели локала).
- `agents.ts` — `toPlanAgents` прокидывает модель live-агента.
- `pricing.ts` — `bonsai/bonsai` в `FREE_MODELS`.
- `cli.ts` — без изменений, кроме уже существующего вызова `resolveStackAgents`.
- `team.ts`, `board.ts`, `swarm.ts`, legacy `build/fix/audit`, `pipeline.ts` не
  меняются.

### Альтернативы

| Решение | Альтернатива | Почему выбрано |
|---|---|---|
| JSON `needs-exploration` | текст `BLOCKED: needs-exploration` | один парсер и один fail-closed контракт |
| `kind?` опционален | нормализация + legacy-render | нормализация ломает `readCheckedPlan` активных прогонов |
| `agentFor` — истина, `state.plan` — зеркало | `state.plan` — истина | чекпоинт может быть частичным; функция восстанавливается из плана |
| модель из live-списка в `step.model` | только workdir-реестр | глобальные агенты допустимы и не должны молча уходить на платную модель |
| A4 на каждом входе | только после парсинга | resume и следующая карточка иначе обходят инвариант |
| переход эскалации в `implementing` | внутри `runChangeStep` | `runChangeStep` не владеет фазой и используется в `closing` |
| `requireChanges=false` после эскалации | хранить pre-local fingerprint | проще и не добавляет поле; gate/verifier всё равно решают |

Условия пересмотра: несколько локальных исполнителей (нужен `agent` в карточке,
а не `kind`); локальный провайдер начнёт отдавать реальную стоимость (убрать
`FREE_MODELS`).

### Бюджет сложности

- Не добавляем: фазу, второй парсер, board-статусы, автоопределение mechanical,
  отдельный модуль состояния, кэш резолва агентов.
- `runChangeStep` не растёт новым циклом: эскалация — в caller'е.
- Поля `cardEscalated`/`escalationFeedback` — два явных флага вместо вывода из
  истории шагов.

### Ошибки и деградация

- Нет `implementer-local` или у него нет модели при `mechanical` → `failed` с id
  карточки, до reviewer и до сессии. `--model` снимает требование модели.
- Невалидный `kind`/`BLOCKED` → `failed`, fail-closed.
- Прерывание → `interrupted`; pending-маркер не даёт считать карточку выполненной.
- Провайдер локала недоступен → обычный `failed` сессии, не A4.
- Частичный diff локала остаётся; платный получает `escalationFeedback`, gate и
  verifier решают. Отдельный reset worktree не вводим.

## C1. Схема карточки: `kind` и legacy-rework

**Зачем?** Planner должен явно размечать механическую работу, а runner — не
ломать уже принятые legacy-планы при точечном rework.

**Что?**
- `StackPlanCard.kind?: "mechanical" | "exploratory"`; отсутствие — exploratory,
  неизвестное значение — ошибка.
- `renderStackPlanMarkdown` печатает `- Тип:` только при наличии поля.
- `assertSingleCardRevision` сравнивает нетронутые карточки без `kind`; целевая
  карточка может измениться содержательно или только по `kind`.
- `mergeSingleCardRevision` собирает новый план: чужие карточки берутся из
  старого объекта, целевая — из ответа planner. В файл попадает ровно одна
  изменённая карточка.
- Planner-промпт (обычный) требует `kind`; card-rework-промпт требует сохранить
  чужие карточки как есть и не добавлять им метку.

**Как?**
1. `src/v2/stack-plan.ts`: тип `StackPlanKind`, поле, валидация, условный рендер.
2. `src/v2/stack.ts`: `stripKind`, нормализация в `assertSingleCardRevision`,
   `mergeSingleCardRevision`; использовать merged-план в `replanning` до рендера
   и review; тексты `buildStackPlannerPrompt`/`buildStackCardPlanPrompt`.
3. `src/__tests__/v2/stack-plan.test.ts`: golden fixture — старый JSON + точный
   `PLAN.md` + SHA-256; неизвестный kind; рендер с kind.
4. `src/__tests__/v2/stack.test.ts`: legacy-план из двух карточек без `kind`,
   planner добавляет kind обеим, целевая меняется содержательно → ревизия
   принята, у нетронутой карточки в `PLAN.md` нет `Тип:`; kind-only целевой
   карточки → принят; полностью идентичная → отклонён.

**Зависимости:** нет.

**Проверка:**
- `node --import tsx --test src/__tests__/v2/stack-plan.test.ts src/__tests__/v2/stack.test.ts`
- Ожидаемо: exact bytes старого `PLAN.md` и его hash совпадают; legacy-rework
  проходит; неизвестный kind падает.

**Откат:** убрать поле и строку рендера; merge-хелпер удалить.

## C2. Агенты, модель локала и стоимость

**Зачем?** `implementer-local` опционален, но если он есть, его модель должна
реально применяться, а не молча заменяться платным run-fallback.

**Что?**
- `StackAgents = Record<StackRole, string> & { implementerLocal?: string;
  implementerLocalModel?: string }`; без локала ключи не добавляются.
- `PlanAgent.model?: string`; `toPlanAgents` прокидывает `provider/model#variant`.
- `resolveStackAgents` ищет `implementer-local` регистронезависимо и берёт его
  модель из live-списка.
- `bonsai/bonsai` — free model в pricing.
- A4-проверка модели: mechanical + local без модели + `--model` не задан →
  `failed`; с `--model` модель считается явным выбором пользователя.

**Как?**
1. `src/v2/planner.ts`: `PlanAgent.model?`.
2. `src/v2/agents.ts`: `toPlanAgents` заполняет `model` через существующий
   `modelRef`.
3. `src/v2/roles.ts`: `StackAgents`, optional id/model; без `assertStackRole`
   для локала; не добавлять ключи при отсутствии агента.
4. `src/v2/stack.ts`: `StackCore.agents`/`RunStackOptions.agents`, валидация
   optional строк; `assertMechanicalAgents(plan, agents, modelExplicit)`;
   `step.model = implementerLocalModel` для локального шага; preflight включает
   локальный шаг.
5. `src/v2/pricing.ts`: `"bonsai/bonsai"` в `FREE_MODELS`.
6. Тесты: `roles.test.ts` (с локалом/без, форма объекта, регистр),
   `pricing.test.ts` (free/variant), `stack.test.ts` (mechanical без локала и без
   модели → `failed` без сессии; legacy-чекпоинт без новых полей),
   `model.test.ts` (`step.model` побеждает профиль/реестр).

**Зависимости:** нет; C4 использует `StackAgents`.

**Проверка:**
- `node --import tsx --test src/__tests__/v2/roles.test.ts src/__tests__/v2/pricing.test.ts src/__tests__/v2/model.test.ts`
- Ожидаемо: без локала объект deep-equal пяти ролям; с локалом появляются id и
  модель; `bonsai/bonsai#xhigh` даёт cost 0 и known; `step.model` перекрывает
  профиль.

**Откат:** вернуть `Record<StackRole, string>` и убрать free-модель; C4 зависит
от типа.

## C3. BLOCKED `needs-exploration` и параметр промпта

**Зачем?** Локал должен машинно остановиться, а платный не должен получать
локальный контракт.

**Что?**
- `ImplementerBlockDefect` получает `"needs-exploration"`.
- `buildStackImplementPrompt` получает флаг фактического исполнителя; правило
  `needs-exploration` печатается только для локала.
- Любой `BLOCKED` от локала трактуется как эскалация; `needs-exploration` от
  платного — как `plan`.

**Как?**
1. `src/v2/block.ts`: расширить union.
2. `src/v2/stack.ts`: параметр `executor: "local" | "paid"` (или `agent`) в
   `buildStackImplementPrompt`; ветка правила; вызовы обновить.
3. `src/__tests__/v2/block.test.ts`: валидный needs-exploration, невалидный
   defect, пустой evidence.
4. `src/__tests__/v2/stack.test.ts`: промпт платного не содержит
   `needs-exploration`; промпт локала содержит.

**Зависимости:** нет; C4 использует значение и флаг.

**Проверка:**
- `node --import tsx --test src/__tests__/v2/block.test.ts`
- Ожидаемо: новый класс парсится; битый JSON и пустой evidence падают; промпты
  различаются.

**Откат:** убрать класс и флаг; C4-маппинг удаляется вместе с ними.

## C4. Маршрутизация, A4 и эскалация

**Зачем?** Runner сам выбирает исполнителя по метке, не платит дважды, не теряет
маршрут и gate-бюджет при resume.

**Что?**
- `planSteps` и `agentFor` используют `kind`/`cardEscalated`/`cardRework`.
- `assertMechanicalAgents` вызывается на всех входах: `planning` (до записи),
  `plan_review`, `implementing`, `replanning` (до review).
- Переход эскалации — в ветке `implementing`; `runChangeStep` только возвращает
  `blocked`.
- `gateAttempt=0`, `requireChanges=false`, `escalationFeedback` при эскалации.
- Verify fail на mechanical → `state.plan`/маршрут платного.

**Как?**
1. `src/v2/stack.ts`:
   - `StackCardProgress` + `hasProgress` + `assertCardProgress` знают
     `cardEscalated`/`escalationFeedback`; legacy → false/undefined, невалидный
     тип → ошибка чекпоинта.
   - `agentFor`; `assertMechanicalAgents`; `planSteps(plan, agents)`.
   - `implementing`: после `readCheckedPlan` — A4; маршрут из `agentFor`; зеркало
     `state.plan` пересобирается/переписывается; шаг получает `step.model` и
     `escalationFeedback`.
   - `plan_review`: A4 после `readCheckedPlan`, до reviewer.
   - `replanning`: A4 после merge/`assertSingleCardRevision`, до reviewer.
   - `runChangeStep` → `blocked`: caller смотрит `outcome.result.agent`.
     Локал: `status="failed"`, `error="escalation pending"`,
     `cardEscalated=true`, `gateAttempt=0`,
     `escalationFeedback=formatImplementerBlock(report)`, зеркало платного,
     persist, рекурсия `implementing`. Платный `needs-exploration` → `plan`.
   - `requireChanges: progress.cardPlanRework === 0 && !progress.cardEscalated`.
   - Сброс `cardEscalated`/`escalationFeedback` при следующей карточке, в
     pass-ветке `replanning` и при verify-rework.
   - `closing` не меняется: любой блокер → `blocked`.
2. `src/__tests__/v2/stack.test.ts`:
   - mechanical → local, exploratory/без kind → paid;
   - любой BLOCKED локала (`needs-exploration`, `plan`, `spec`) → ровно один
     платный вызов, `cardRework=0`, `cardPlanRework=0`, оба агента в артефактах;
   - падение после эскалации → resume не зовёт локала, `run.json` содержит
     `failed + escalation pending`;
   - локал провалил gate, затем BLOCKED → платный получает свой gate-retry;
   - локал пишет файл и блокируется, платный ничего не пишет → нет
     `produced no changes`, решают gate/verifier;
   - платный `needs-exploration` → `replanning`;
   - verify fail на mechanical → rework платным;
   - A4: нет локала/модели в `planning`, `plan_review`, `implementing`,
     `replanning` → `failed` без сессии; старый `PLAN.md`/hash не изменены;
   - legacy-чекпоинт без `cardEscalated`/`kind` → всё платное, без падений;
   - `escalationFeedback` локала виден в промпте платного.

**Зависимости:** C1, C2, C3.

**Проверка:**
- `node --import tsx --test src/__tests__/v2/stack.test.ts`
- Ожидаемо: все сценарии выше зелёные; в `run.json` между эскалацией и платным
  вызовом ровно один pending-маркер.

**Откат:** вернуть `planSteps(plan, string)`, убрать поля и ветку эскалации;
`kind`/`needs-exploration` можно оставить неиспользуемыми.

## C5. Локальный агент, документация и полная верификация

**Зачем?** Фича бесполезна без агента в проекте, а старые инварианты прямо
запрещают новый маршрут.

**Что?**
- `.opencode/agents/implementer-local.md`: `kind: mechanical`, JSON
  `needs-exploration`, модель `bonsai/bonsai#xhigh`, без `role`, без правок
  SPEC/PLAN (шаг «отметить карточку в PLAN.md» удалён).
- `src/v2/README.md`: маршрут, эскалация, A4, установка агента, источник модели.
- `SYSTEM_INVARIANTS.md`: новый C13 + правки C1 (пять ролей, local — не роль),
  C4 (`kind?`), C5 (verify-rework mechanical → paid, pending, fingerprint),
  C12 (`needs-exploration` от локала/платного).
- `ARCHITECTURE.md`: строка `stack.ts` и абзац о локальном исполнителе.
- `.context/next-steps-deus.md`, `Project-Systems/INDEX.md`: статус.

**Как?**
1. Создать агента; `role` не задавать; в промпте запретить правку
   SPEC/PLAN/plan.json.
2. Обновить доки и инварианты; проверить, что C1/C4/C5/C12 не противоречат.
3. Worktree smoke — только после коммита агента или с `--no-worktree`; smoke не
   заменяет A1–A7.
4. Записать evidence в `.context/code-verification-report-implementer-split.md`.

**Зависимости:** C1–C4.

**Проверка:**
- `npm run typecheck` — exit 0.
- `npm test -- --test-reporter=dot` — fail 0, skipped 0.
- `git diff --check` — exit 0.
- `opencode models | grep bonsai` — модель доступна; иначе зафиксировать
  ограничение.

**Откат:** удалить агента и вернуть доки; код C1–C4 остаётся, mechanical-карточки
падают по A4 — ожидаемо.

## Матрица проверок по фазам

| После | Команда | Ожидание |
|---|---|---|
| C1 | `node --import tsx --test src/__tests__/v2/stack-plan.test.ts src/__tests__/v2/stack.test.ts` | golden bytes/hash, legacy-rework |
| C2 | `node --import tsx --test src/__tests__/v2/roles.test.ts src/__tests__/v2/pricing.test.ts src/__tests__/v2/model.test.ts` | id/model, free, приоритет step.model |
| C3 | `node --import tsx --test src/__tests__/v2/block.test.ts` | класс и fail-closed |
| C4 | `node --import tsx --test src/__tests__/v2/stack.test.ts` | A1–A5, A7, resume, gate |
| C5 | `npm run typecheck && npm test -- --test-reporter=dot` | 0 ошибок, fail 0 |

## Риски плана

1. **Двойной расход при resume эскалации.** Снимается `failed: "escalation
   pending"` до платного вызова и тестом на `run.json` между вызовами.
2. **Ломающий hash legacy-прогонов.** Снимается optional `kind`, golden fixture и
   merge-планом; тест exact bytes обязателен.
3. **Тихий платный фолбэк локала.** Снимается моделью из live-списка в
   `step.model` и A4-проверкой «нет модели → failed».
4. **Локал оставил частичный diff.** `requireChanges=false` + `escalationFeedback`
   + gate/verifier; отдельный reset worktree не вводим.
5. **Planner злоупотребляет `mechanical`.** Первый verify fail возвращает карточку
   платному; цена ошибки — один локальный прогон и один rework.
6. **Глобальный агент без workdir-записи.** Для model policy это теперь
   допустимо: модель приходит из live-списка. Для worktree smoke файл должен быть
   закоммичен — это operational-ограничение, а не A1.
