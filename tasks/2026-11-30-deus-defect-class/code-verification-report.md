# Code verification — defect class in verify

> Дата: 2026-11-30
> Задача: `SPEC.md` / `PLAN.md` — дефект `code|plan|spec|environment|none`
> Метод: ручной review в основном контексте по `code-verifier`; субагенты не вызывались.

## F. Соответствие SPEC/PLAN

Реализованы C1–C6:

| Карточка | Что сделано | Файлы |
|---|---|---|
| C1 | `Verdict.defect`, строгая матрица, legacy-нормализация, контракты plan/verifier промптов | `src/v2/verdict.ts`, `src/v2/stack.ts`, тесты |
| C2 | Машинный `BLOCKED`-парсер, fail-closed на невалидном отчёте | `src/v2/block.ts`, `block.test.ts` |
| C3 | `cardPlanRework`, `verifiedPlanHash`, фаза `replanning`, `assertSingleCardRevision`, allowlist чтения документов | `src/v2/stack.ts`, `stack.test.ts` |
| C4 | Ветвление verify по `defect`, планировщик одной карточки + targeted review, запись плана только после pass, stale-verdict по hash | `src/v2/stack.ts`, `stack.test.ts` |
| C5 | `BLOCKED` из implementer до gate, маршруты plan/spec, blocked в close | `src/v2/stack.ts`, `stack.test.ts` |
| C6 | Промпты агентов, README, инварианты, next-steps, `run.md` | `.opencode/agents/*.md`, `src/v2/README.md`, `SYSTEM_INVARIANTS.md`, `src/v2/pipeline.ts` |

Публичный CLI, exit codes, `deus.json`, team/board/swarm/legacy pipelines не
менялись.

## G. Регрессионный анализ

- `parseVerdict` теперь требует `defect`; единственный runtime-потребитель —
  stack. Legacy `build/fix/audit`, `--from-plan` и swarm вердикты не парсят.
- Старый checkpoint без `cardPlanRework`/`verifiedPlanHash` читается как `0`/unknown;
  добавлен тест legacy C4.
- `PLAN.md`/`plan.json` пишет только runner; при ошибке planner/reviewer файлы
  не перезаписываются, старый hash остаётся валидным.
- Plan-rework не тратит `cardRework`; второй plan-дефект останавливает run.
- Повторная проверка после правки плана гарантирована `verifiedPlanHash` —
  старый verify-вердикт не переиспользуется.
- После plan-rework `requireChanges` снят для этой карточки: gate и verifier
  остаются, но корректный «нулевой» diff не падает.
- `team.ts`, `board.ts`, `swarm.ts` не тронуты: stack не является board-driven
  runner'ом, `team-max-attempts` относится к lead rework.

## H. Безопасность и наблюдаемость

- Новых сетевых вызовов, прав, зависимостей и точек входа нет.
- Ввод моделей (verdict/BLOCKED/plan/review JSON) валидируется fail-closed.
- Артефакты: `card-plan-<id>` шаг, `card-plan-review-<id>.md`, `run.md` с
  `Card plan rework` и фазой `replanning`.
- `[Critical]`: нет.
- `[Major]`: нет после правок ревью (allowlist фаз, сброс счётчиков,
  `requireChanges`, отдельный accessor).
- `[Minor]`: live provider-прогон не выполнялся; сценарии проверены
  детерминированным `FakeExecutor`, реальные модели не подтверждены.

## Evidence

| Команда | Exit | Результат |
|---|---:|---|
| `npm run typecheck` | 0 | без ошибок |
| `node --import tsx --test src/__tests__/v2/stack.test.ts src/__tests__/v2/verdict.test.ts src/__tests__/v2/block.test.ts` | 0 | 57/57 |
| `npm test -- --test-reporter=dot` | 0 | 678/678, fail 0, skipped 0 |
| `git diff --check` | 0 | без вывода |

Покрытые сценарии:

- матрица `defect` и legacy-нормализация;
- BLOCKED plain/fenced/невалидный;
- verifier `changes_requested + plan` → planner 1, targeted review 1, повторный
  implement и verify, old verdict не переиспользован;
- второй plan-дефект → `blocked` без второго planner;
- `spec`/`environment` → `blocked` без planner/implementer/close;
- planner меняет goal → `blocked`, старый план валиден;
- implementer BLOCKED plan → planner → успешный run; BLOCKED spec → blocked;
- resume `replanning` без повторной оплаты planner;
- legacy C4 checkpoint без новых полей.

## Docs delta

- `src/v2/README.md` — lifecycle, `replanning`, контракты verdict/BLOCKED.
- `SYSTEM_INVARIANTS.md` — раздел C12.
- `.opencode/agents/verifier.md`, `.opencode/agents/implementer.md`.
- `.context/next-steps-deus.md`, `Project-Systems/INDEX.md`.

## Ограничения

Live-прогон на `opencode-go/deepseek-v4.1-flash#high` или
`opencode-go/hy4-flash-free#high` не запускался: задача закрыта на детерминированных
stack-тестах. Если нужен live-smoke, его следует считать отдельным evidence, а не
заменой этих тестов.
