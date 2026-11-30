# Deus defect class in verify

status: done
completed: 2026-12-01
commit: 1761997

## Результат

- `Verdict.defect`: `code | plan | spec | environment | none`, строгая матрица,
  `pass` только с `none`.
- `src/v2/block.ts` — машинный `BLOCKED` implementer с evidence, fail-closed.
- `changes_requested + plan` → фаза `replanning`: planner меняет ровно одну
  карточку, targeted reviewer проверяет её, `PLAN.md`/`plan.json` пишутся только
  после `pass`.
- `spec`/`environment` → `blocked`; второй plan-дефект → `blocked`.
- Отдельные `cardPlanRework` и `cardRework`, `verifiedPlanHash` против повторного
  использования старого verify-вердикта.
- Legacy-чекпоинты и вердикты читаются без миграции.

## Evidence

- `npm run typecheck` — exit 0.
- `node --import tsx --test src/__tests__/v2/stack.test.ts src/__tests__/v2/verdict.test.ts src/__tests__/v2/block.test.ts` — 57/57.
- `npm test -- --test-reporter=dot` — 678/678, fail 0, skipped 0.
- `git diff --check` — exit 0.

Артефакты:

- [`SPEC.md`](SPEC.md);
- [`PLAN.md`](PLAN.md);
- [`plan-review-report.md`](plan-review-report.md);
- [`code-verification-report.md`](code-verification-report.md).

## Следующий шаг

Live provider-прогон не выполнялся; сценарии покрыты детерминированным
`FakeExecutor`. Если нужен live-smoke — это отдельное evidence, а не замена
тестов.
