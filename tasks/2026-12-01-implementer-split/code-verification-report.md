# Code verification — implementer split

> Дата: 2026-12-01
> Задача: `SPEC.md` / `PLAN.md` — механические карточки на `implementer-local`
> Метод: реализация C1–C5 и прогон проверок в основном контексте; review плана —
> отдельный `plan-reviewer`.

## F. Соответствие SPEC/PLAN

| Карточка | Что сделано | Файлы |
|---|---|---|
| C1 | `kind?: mechanical\|exploratory`, условный рендер `- Тип:`, сравнение legacy-ревизии без `kind`, `mergeSingleCardRevision`, golden fixture | `src/v2/stack-plan.ts`, `src/v2/stack.ts`, `stack-plan.test.ts`, `stack.test.ts` |
| C2 | `StackAgents` с id/моделью локала из live-списка, `PlanAgent.model`, `step.model`, free `bonsai/bonsai`, preflight | `src/v2/planner.ts`, `agents.ts`, `roles.ts`, `stack.ts`, `pricing.ts`, тесты |
| C3 | `needs-exploration` в строгом BLOCKED, промпт параметризован исполнителем | `src/v2/block.ts`, `stack.ts`, `block.test.ts` |
| C4 | `agentFor`, A4 на `planning`/`plan_review`/`implementing`/`replanning`, эскалация в ветке `implementing`, `gateAttempt=0`, `requireChanges=false`, `escalationFeedback`, verify-rework платным | `src/v2/stack.ts`, `stack.test.ts` |
| C5 | Агент `implementer-local`, README, C13 + правки C1/C4/C5/C12, ARCHITECTURE, next-steps | `.opencode/agents/*.md`, `src/v2/README.md`, `SYSTEM_INVARIANTS.md`, `ARCHITECTURE.md` |

Публичный CLI, exit codes, `deus.json`, team/board/swarm/legacy не менялись.

## G. Регрессионный анализ

- Legacy `plan.json`/`PLAN.md` без `kind` рендерится байт-в-байт; golden hash
  `069cf935…` закреплён тестом.
- Legacy card-rework, где planner добавил `kind` чужим карточкам, принимается:
  runner пишет чужие карточки из старого плана, меняется ровно одна.
- Маршрут имеет один источник (`agentFor`); `state.plan` пересобирается, если
  отсутствует или расходится. Resume-тест с испорченным зеркалом зелёный.
- A4 проверяется на всех входах; тесты `planning`, `plan_review`, `implementing`.
- Эскалация не тратит `cardRework`/`cardPlanRework`; `gateAttempt` сбрасывается,
  платный получает собственный retry; пустой diff после локала не валит карточку.
- `needs-exploration` от платного уходит в `replanning`; от локала любой класс —
  эскалация.
- `PlanAgent.model` не влияет на planner/team/swarm: используется только в
  `resolveStackAgents` и `step.model`.

## H. Безопасность и наблюдаемость

- Новых сетевых вызовов, прав и зависимостей нет.
- Ввод моделей (`kind`, BLOCKED, plan/review/verdict JSON) валидируется fail-closed.
- Артефакты: `card-01-<id>-diff.md` с агентом/моделью, `-escalation-pending`
  artifact, `escalationFeedback` в промпте платного.
- `[Critical]`: нет.
- `[Major]`: нет.
- `[Minor]`: live-прогон локальной модели не выполнялся; сценарии покрыты
  детерминированным `FakeExecutor`. `bonsai/bonsai` присутствует в
  `opencode models`, но реальная сессия не запускалась.

## Evidence

| Команда | Exit | Результат |
|---|---:|---|
| `npm run typecheck` | 0 | без ошибок |
| `node --import tsx --test src/__tests__/v2/stack.test.ts` | 0 | 57/57 |
| `node --import tsx --test src/__tests__/v2/stack-plan.test.ts src/__tests__/v2/roles.test.ts src/__tests__/v2/block.test.ts src/__tests__/v2/pricing.test.ts` | 0 | 36/36 |
| `npm test -- --test-reporter=dot` | 0 | 695/695, fail 0, skipped 0 |
| `git diff --check` | 0 | без вывода |

Покрытые сценарии:

- mechanical → local, exploratory/без kind → paid;
- любой BLOCKED локала → один платный вызов, rework 0/0, feedback в промпте;
- resume эскалации без повторного локала и с `failed + escalation pending` в
  чекпоинте;
- локальный gate fail → эскалация → платный получает свой retry;
- локал оставил diff, платный без изменений → карточка не падает;
- платный `needs-exploration` → один plan-rework;
- verify fail mechanical → rework платным;
- A4 без агента и без модели, включая resume `plan_review`/`implementing`;
- legacy-ревизия с добавленным `kind` и stale `state.plan`;
- golden bytes/hash legacy-плана.

## Docs delta

- `src/v2/README.md` — маршрут, эскалация, A4, установка агента, модель.
- `SYSTEM_INVARIANTS.md` — C13 и правки C1/C4/C5/C12.
- `ARCHITECTURE.md` — маршрут `stack.ts` и локальный исполнитель.
- `.opencode/agents/implementer-local.md`, `.opencode/agents/implementer.md`.
- `.context/next-steps-deus.md`, `Project-Systems/INDEX.md`.

## Ограничения

Live-прогон `implementer-local` на локальном сервере не запускался: задача
закрыта детерминированными тестами. Для реального smoke нужен поднятый
`bonsai`-провайдер и закоммиченный файл агента (worktree создаётся из HEAD).
