# Deus board core — phase 1 (graph, notes, awaiting_spec)

status: done
completed: 2026-12-07
commits: 2190bda (C1–C8), 5a3de77 (C9 verified); архив — коммитом, добавляющим этот каталог

## Результат

- Phase 1 закрыта: shared ready-parity, `--board-graph` (text/mermaid/JSON), `--board-message`/`task/human-message`, статус `awaiting_spec`, schema v6, CLI `await-spec`/`spec-ready`, team exit 2, README + C15.
- C9: 825/825 tests, 122 suites, typecheck 0, diff-check 0, read-only smoke; live smoke `not required` (платные прогоны вне scope).
- `[Critical]`/`[Major]` нет; Minor — только редакционные неточности SPEC/README.
- Phase 2 (мини-стек: `flow=stack`, `card.json`, `stack_run`, auto-approval, cost reconciliation, Q1/Q3/Q4/Q5) в phase 1 не входила и отложена.

## Evidence

- [SPEC.md](SPEC.md), [PLAN.md](PLAN.md)
- [plan-review-report-phase1-2.md](plan-review-report-phase1-2.md) — принятое ревью (0 Critical/0 Major)
- [code-verification-report-c1.md](code-verification-report-c1.md) … c7 — посуточные verify
- [code-verification-report-board-phase1.md](code-verification-report-board-phase1.md) — C9, финальный гейт
- Отчёт C8 отдельным файлом не сохранялся (docs-only pass зафиксирован в чате); см. `PLAN.md` C8.
- Исходные отчёты остаются в `.context/` (gitignored).

## Следующий шаг

Для phase 1 — нет. Phase 2 mini-stack начинается отдельным SPEC/PLAN (discovery 2026-12-07).
