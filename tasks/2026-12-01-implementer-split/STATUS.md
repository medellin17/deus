# Deus implementer split

status: done
completed: 2026-12-01
commit: 5ad032a

## Результат

- `kind: mechanical | exploratory` в StackPlan; поле опционально, старые
  `plan.json`/`PLAN.md` без него читаются и рендерятся байт-в-байт (golden hash).
- `implementer-local` — опциональный исполнитель mechanical-карточек, не шестая
  роль stack. Его модель берётся из live-списка агентов и попадает в `step.model`.
- A4: mechanical-карточка без агента или без модели падает `failed` до reviewer и
  до любой сессии на всех входах (`planning`, `plan_review`, `implementing`,
  `replanning`).
- Любой `BLOCKED` локала эскалирует карточку платному `implementer` один раз:
  `cardRework`/`cardPlanRework` не тратятся, `gateAttempt` сбрасывается,
  `requireChanges` выключается, evidence уходит в `escalationFeedback`.
- `needs-exploration` принимается только от локала; у платного трактуется как
  `plan`. Verify fail на mechanical-карточке уходит в rework платному.
- Маршрут считается только `agentFor`; `state.plan[current].agent` — зеркало,
  пересобирается из чекпоинта на resume.
- Legacy card-rework, где planner добавил `kind` чужим карточкам, принимается:
  чужие карточки пишутся из старого принятого плана.
- `bonsai/bonsai` добавлен в `FREE_MODELS`, иначе `--max-cost` валил локальные шаги.
- Инвариант C13 и правки C1/C4/C5/C12 в `SYSTEM_INVARIANTS.md`.

## Evidence

- `npm run typecheck` — exit 0.
- `node --import tsx --test src/__tests__/v2/stack.test.ts` — 57/57.
- `node --import tsx --test src/__tests__/v2/stack-plan.test.ts src/__tests__/v2/roles.test.ts src/__tests__/v2/block.test.ts src/__tests__/v2/pricing.test.ts` — 36/36.
- `npm test -- --test-reporter=dot` — 695/695, fail 0, skipped 0.
- `git diff --check` — exit 0.

Артефакты:

- [`SPEC.md`](SPEC.md);
- [`PLAN.md`](PLAN.md);
- [`plan-review-report.md`](plan-review-report.md) — review #1, fail (M1–M9);
- [`plan-review-report-2.md`](plan-review-report-2.md) — review #2, pass;
- [`code-verification-report.md`](code-verification-report.md).

## Следующий шаг

Live-прогон `implementer-local` на реальном провайдере не выполнялся: сценарии
покрыты детерминированным `FakeExecutor`. Для smoke нужен поднятый
`bonsai`-провайдер и закоммиченный файл агента (worktree создаётся из HEAD).
Это отдельное evidence, а не замена тестам.
