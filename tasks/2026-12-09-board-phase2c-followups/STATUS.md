# STATUS — board phase 2c follow-ups (S1–S5)

status: done

## Итог

Задача `2026-12-09-board-phase2c-followups` закрыта: C1–C5 реализованы и прошли
независимый verify (`pass`). Изменения (код + тесты + `SPEC.md`/`PLAN.md`)
закоммичены и запушены в `master` коммитом
`feat(v2): follow-up fixes — preflight/stepModels, required modelFor, cold-start retry, README, C5 mid-run fail-closed e2e`.

Гейт на закрытие: `npm test` — 1168/1168, `npm run typecheck` — 0.

## Next step

Нет — задача завершена. Активных `SPEC.md`/`PLAN.md` в корне нет (перенесены сюда);
заготовки под следующую задачу не создавались.

## Ссылки

- `SPEC.md`, `PLAN.md` — эта папка (scope S1–S5, карточки C1–C5, §OQ3, §Resume).
- `reports/` — verify `code-verification-report-c1-followups.md` … `c5-followups.md`.
- `DESIGN-DECISIONS.md` — § «Board phase 2c — follow-ups».
- Предыдущая задача: `tasks/2026-12-08-board-phase2c/` (plan-review r1–r3 лежат там).

## Не делать

- #5 cross-actor resume — `won't-fix`: escape §8.3 п.8 остаётся ограниченным
  `assignee === actor`.
- Новые CLI-команды/флаги/exit-коды, live/paid-прогоны, смена `board.db` v7 и форматов
  `card.json`/`team.json` — вне scope (см. `PLAN.md` §0 non-goals).

## Открытые minor (кандидаты, не блокеры)

- C1 — маппинг role→step-id дублирует id из `card-stack.ts`.
- C4 — README не называет третий случай `invalid_checkpoint` (applied-ключ без complete).
