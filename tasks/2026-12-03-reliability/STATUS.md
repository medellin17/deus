# Deus reliability: team cost on resume + SPEC approval

status: done
completed: 2026-12-06
commits: 8062780, 300e0fe, 512ebe1

## Результат

- Team resume восстанавливает total work/lead cost из `team.json.summary`, не обнуляет и не удваивает потолок; unknown/битые числа — fail-closed.
- `--approve-spec` переписывает `Status:` на `confirmed`, хеширует итоговые байты, пишет `questions.md`, печатает вопросы и передаёт их planner/reviewer.
- Документация и инварианты обновлены: `src/v2/README.md`, `SYSTEM_INVARIANTS.md` C3/C8, `next-steps`, `INDEX.md`.
- Unit/typecheck: 748/748, exit 0, `git diff --check` 0.
- Live-матрикс: 4/4 pass, расход $0.025583172 из конверта $0.50.

## Evidence

- [`SPEC.md`](SPEC.md), [`PLAN.md`](PLAN.md)
- [`plan-review-report.md`](plan-review-report.md)
- [`code-verification-report.md`](code-verification-report.md)
- [`code-verification-report-project-health-2026-12-06.md`](code-verification-report-project-health-2026-12-06.md)
- [`live-matrix-2026-12-06.md`](live-matrix-2026-12-06.md)

## Live-матрикс

- budget stop, реальное накопление + resume — pass, $0.002244426;
- параллельный пул `--team-parallel 3` — pass, $0.006819954;
- эскалация `implementer-local` → `implementer` + resume — pass, $0.007014960 + $0.009503832;
- unknown price preflight — pass, $0;
- суммарно $0.025583172, `Defect class: none`.

## Следующий шаг

Новая задача — доска идей → спека → реализация (`DESIGN-BOARD-IDEAS.md`), первый шаг `--board-graph`. Отложено: дробление `SYSTEM_INVARIANTS.md`, V1-дрейф не чиним.

## Решения не делать

- Миссии/DAG/Steward и жёсткий post-session cap — вне scope.
- V1 не развивать; файлы сохранены целиком.
