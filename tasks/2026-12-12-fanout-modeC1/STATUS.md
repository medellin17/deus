# STATUS — fan-out режим C1, adapter «план → доска» (2026-12-12)

status: done
completed: 2026-12-12
commits: 57a08d7 (фича C1); архив — этим переездом до chore-коммита

## Итог

Задача закрыта: fan-out режим C1 (adapter «план → доска»: принятый план
раскладывается в задачи доски по слоям с полными serial-рёбрами,
crash-guard `--team-run`, метрика critical-path layered vs serial)
реализован по `SPEC.md`/`PLAN.md`, карточки C1–C9 и C5a выполнены и
прошли независимый verify, включая final gate (`pass`). Код и тесты
закоммичены коммитом `57a08d7`
(`feat(stack): plan-to-board adapter fan-out mode C1`).

Evidence final gate (`reports/fanout-modeC1-verification.md`):
`npm run typecheck` → 0; полный `npm test` → 1422 tests / 188 suites,
pass 1422, fail 0; 18 поименованных сьютов карточки зелёные по отдельности.
Live/paid прогоны не запускались и evidence не считаются.

`SPEC.md`, `PLAN.md` и отчёты перенесены в эту папку; оригиналы отчётов
остаются в `.context/` (копии в `reports/`).

## Next step

нет (коммит этого архива) — задача завершена. Активных `SPEC.md`/`PLAN.md`
в корне нет.

## Ссылки

- `SPEC.md`, `PLAN.md` — эта папка (режим C1, решения Q1–Q7, карточки
  C1–C9 + C5a, non-goals PLAN §5).
- `reports/` — ревью плана (`plan-review-c1-*`,
  `plan-review-c1-guard-targeted*`) и верификации
  (`code-verification-report-modeC1-c1` … `-c9`, включая c3-r2,
  c4-lock/mapping, c5a-integration/predicate, c8-r2;
  `fanout-modeC1-verification.md` — final gate C9).
- Коммит `57a08d7` — код, тесты и доки режима C1.

## Не делать

См. `PLAN.md` §5 («Что этот план сознательно не делает»):

- C2 (шарды одной карточки), auto-handoff stack→team, единый run kind и
  kind-роутинг `mechanical → implementer-local`.
- Staging-статусы, авто-repair/авто-`cancel` partial-набора и
  «операторский только-ручной режим» — выбран guard `--team-run`
  (отказ `partial_set`, recovery повторным adapter'ом).
- Новые колонки/миграции БД, новые агенты и permission-правила; команда/
  доска молча не создаются, сессии из adapter'а не запускаются.
- Автоматический revert/bisect при aggregate-провале (C18).
- Правка `DESIGN-FANOUT.md` и `SPEC.md` — отдельным решением.
- Live/paid прогоны как evidence.
