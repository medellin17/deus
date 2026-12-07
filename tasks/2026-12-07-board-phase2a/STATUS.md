# Deus board — phase 2a (durability + planning)

status: done
completed: 2026-12-07
commits: faf5168 (2a); архив — этим коммитом

## Результат

- Схема v7: `flow`/`stack_run`, миграции v4/v5/v6→v7, read-only v6.
- `card.json` — единственный writer (`card-checkpoint`), CAS, approval/hash, usage ledger.
- `card-stack`: discover, adoption, auto/human approval, planning, plan_review, hash guard, один rework, staging-останов `implementing/blocked`.
- Team: recovery до выбора задач, `recoverStack` одной транзакцией, attach после `start`, card до первой сессии, cross-run, retry/reset.
- CLI: `--board-flow` (live только `session`), `set-flow`, `reset-stack`, stack `spec-ready`; `--board` stack-строки.
- `costKnown=false` для stack; live `flow=stack` выключен до 2c.
- C12: 980/980 tests, 412 targeted, typecheck 0, diff-check 0, e2e crash-окон/restore/m2/m5; live smoke not required.

## Evidence

- [SPEC.md](SPEC.md), [PLAN.md](PLAN.md)
- [plan-review-report-phase2a.md](plan-review-report-phase2a.md) — принятое ревью (после Rework 1b)
- [code-verification-report-c1-phase2a.md](code-verification-report-c1-phase2a.md) … c11 — посуточные verify
- [code-verification-report-board-phase2a.md](code-verification-report-board-phase2a.md) — C12, финальный гейт
- Исходные отчёты остаются в `.context/` (gitignored).

## Открытые риски

- Межпроцессный CAS не атомарен (C3 verify: 16/30 «оба выиграли»); для live нужен lock/сериализация — учесть в 2b/2c.
- `costKnown=false` — fail-closed заглушка; reconciliation/`appliedUsageKeys` — 2c.
- Staging-останов `implementing/blocked` заменяется продолжением implementing в 2b.

## Следующий шаг

2b: implementing + external merge — отдельный PLAN после verify 2a.
