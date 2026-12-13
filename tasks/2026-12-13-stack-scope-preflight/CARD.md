# Карточка: stack scope + preflight проверок (2026-12-13)

Статус: предложена, ждёт разбора оркестратором. Не начата.
Источник идеи: Sky (`teo-nex/Sky`) — контракт воркера с точным списком
файлов и preflight команд проверок до запуска модели. В gemini-skills
промптная часть уже внедрена (см. «Связанный diff»); здесь — кодовая
часть для раннера deus.

## Проблема

1. **Scope записи не enforced.** Поле `files` в карточке стека уже есть,
   но необязательное, и gate его не сверяет: исполнитель может править
   любые файлы worktree, лишнее ловится только глазами reviewer/verifier.
2. **Команды проверок узнают поздно.** Если команды из карточки нет в
   окружении, это выясняется на gate — после того, как платная сессия
   исполнителя уже отработала.

## Что уже есть в коде (не переделывать)

- `StackPlanCard.files?: string[]` — опциональные литеральные пути,
  валидация `parseCardFiles` (1..20, без glob/`..`/дублей):
  [`src/v2/stack-plan.ts`](../../src/v2/stack-plan.ts) строки 26–40, 94+.
- Поле рендерится в `PLAN.md` («Файлы: …») и используется для disjointness
  параллельной раскладки доски (`plan-board-core.ts`, `filesOverlap`).
- Planner-промпт стекa упоминает `files` как необязательное:
  [`src/v2/stack.ts`](../../src/v2/stack.ts) строка 737, схема — строка 746.
- Gate карточки: fingerprint «нет изменений» + `runGate`
  ([`src/v2/gate.ts`](../../src/v2/gate.ts) строка 80), вызовы в
  [`src/v2/card-stack.ts`](../../src/v2/card-stack.ts) строки 1586, 1756.
- Diff карточки уже собирается для evidence: `collectStackDiff`
  (вызовы `card-stack.ts` строки 1771, 1841, 2285).
- Runner-owned файлы (`SPEC.md`, `PLAN.md`, `plan.json`, `.deus/**`)
  из сверок уже исключаются — см. инвариант в
  [`invariants/stack.md`](../../invariants/stack.md) и описание gate в
  [`src/v2/docs/pipelines.md`](../../src/v2/docs/pipelines.md).

## Предложение — три карточки

### C1. `files` обязателен для mechanical

- Planner-промпт: для `kind: mechanical` поле `files` обязательно;
  для `exploratory` — по-прежнему опционально.
- Валидация в `stack-plan.ts`: mechanical-карточка без `files` —
  plan-дефект по образцу потолка карточек (один rework с просьбой
  заполнить scope, второй такой план — `blocked`, отдельная метрика,
  не `planRework` ревьюера).
- Легаси: старые `plan.json` без `files` читаютcя как раньше
  (отсутствие = scope не объявлен, см. C2).

Проверка: unit-тесты парсера плана (mechanical без files → rework-путь;
exploratory без files → ок; легаси-план без files → ок).

### C2. Gate сверяет diff со scope mechanical-карточки

- После implement, до/вместе с `runGate`: множество изменённых путей
  diff (`collectStackDiff`, минус runner-owned) ⊆ `card.files`.
  Лишнее = провал gate: список чужих файлов уходит в feedback на
  gate-retry (существующая механика попыток, `gateAttempt` не тратит
  verifier rework — как сейчас у `runGate`).
- `card.files` отсутствует (exploratory или легаси) — проверка
  пропускается, поведение прежнее.
- Дефект вне scope — это дефект кода исполнителя, не плана: ветка
  `defect: code` (один rework implementer), не replanning.

Проверка: тесты card-stack с fake executor — (а) diff внутри scope →
pass; (б) diff вне scope → gate fail с именами файлов в feedback;
(в) exploratory без files → прежнее поведение.

### C3. Preflight команд проверок перед платной сессией

- Перед запуском платной implement-сессии карточки раннер разрешает
  первый токен каждой команды из `card.checks` в worktree
  (`command -v`-эквивалент; shells-формы `sh -c …` — разрешать по `sh`).
- Не найдена команда → не запускать сессию: ветка plan-дефекта на одну
  карточку (`defect: plan`, существующая механика replanning + targeted
  review), со списком отсутствующих команд в feedback планировщику.
- Mechanical-карточки preflight не получают (цена ошибки дешевле) —
  как в gemini-версии. Команду, уже подтверждённую зелёным gate в этом
  run, повторно не проверяем.

Проверка: тесты — (а) отсутствующий executable → сессии нет, фаза
`planning` одной карточки; (б) все команды есть → сессия идёт;
(в) повторная карточка с той же командой → preflight пропущен.

## Инварианты и доки (обязательно по правилам репозитория)

- Новый инвариант в [`invariants/stack.md`](../../invariants/stack.md)
  или [`invariants/pipelines.md`](../../invariants/pipelines.md) (рядом
  с C11 verification gate): правило + почему + проверка тестом.
- Обновить [`src/v2/docs/pipelines.md`](../../src/v2/docs/pipelines.md)
  (секции gate/stack) и при необходимости
  [`src/v2/docs/config.md`](../../src/v2/docs/config.md).
- `npm run typecheck` и `npm test` зелёные; unit-тесты с fake executor,
  live smoke не заменяет.

## Не входит (non-goals)

- Snapshot/worktree «только объявленные файлы» как у Sky — не берём:
  worktree deus + сверка diff дают нужную гарантию дешевле.
- Запрет чтения вне `files` — не enforced (только запись). Чтение
  лишнего ловится только токенами, не машиной.
- Контейнерная изоляция gate (проверки в контейнере) — отдельная
  тема hardening, сюда не входит.
- V1 — заморожен, не трогаем.

## Открытые вопросы для оркестратора

1. C2: scope-нарушение — gate-retry или сразу `defect: code`? Предложен
   gate-retry с feedback; если исполнитель дважды вышел за scope —
   stop или rework? Нужен явный лимит.
2. C3: preflight для static-пайплайнов (`build/fix`) из `deus.json`
   checks — туда же или только stack? Предложено только stack.
3. C1: mechanical без `files` — rework планировщика или жёсткий fail?
   Предложен rework по образцу PlanCardLimitError.

## Связанный diff (gemini-skills, промптная версия уже сделана)

- `skills/plan-creator/SKILL.md`: `Files:` = scope записи mechanical, добавлен
  `Read:` — [../../../gemini-upgrade/gemini-skills/skills/plan-creator/SKILL.md](../../../gemini-upgrade/gemini-skills/skills/plan-creator/SKILL.md)
- `skills/agentic-orchestrator/SKILL.md`: секции Preflight и Scope-gate —
  [../../../gemini-upgrade/gemini-skills/skills/agentic-orchestrator/SKILL.md](../../../gemini-upgrade/gemini-skills/skills/agentic-orchestrator/SKILL.md)
- Граница разделения раннер/скилл зафиксирована в
  [`DESIGN-ORCHESTRATOR-PARITY.md`](../../DESIGN-ORCHESTRATOR-PARITY.md).

## Ссылки

- Sky, откуда идея: https://github.com/teo-nex/Sky — контракт воркера
  (`sky_delegate`: read/write/create + checks), preflight
  `CHECK_EXECUTABLE_MISSING` до вызова модели.
- Текущее устройство gate: [`src/v2/docs/pipelines.md`](../../src/v2/docs/pipelines.md),
  инвариант C11: [`invariants/pipelines.md`](../../invariants/pipelines.md).
- Навигация репозитория: [`INDEX.md`](../../INDEX.md),
  правила: [`AGENTS.md`](../../AGENTS.md).
