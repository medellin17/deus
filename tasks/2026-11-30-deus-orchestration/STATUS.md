# Deus V2 — role-based orchestration

status: done
completed: 2026-11-30
commit: 5221883

## Результат

Закрыты C0–C11:

- единая model policy и пять ролей stack;
- structured verdicts и один bounded rework;
- stack discover → SPEC approval → planner → plan review → cards/gate/verify → close;
- CLI/artifacts/safe apply и resume с сохранённым явным `--model`;
- team task agent/model/policy и безопасный resume;
- bounded read-only swarm с handoff/limit/fingerprint;
- opt-in `pipelineAgents` без изменения legacy `build/fix/audit`;
- полная верификация и controlled stack/team/swarm smoke.

## Evidence

- `npm run typecheck` — exit 0.
- `npm test -- --test-reporter=dot` — 663/663.
- `npm run v2:smoke` — ok на Hy4 Free и DeepSeek V4.1 Flash `high`.
- `git diff --check` — exit 0.
- Успешный stack run: `run-20261130T092551607Z`, merge `4041459`.
- Team run: `run-20261130T093228065Z`, merge `ab0683d`; resume не повторил merge.
- Swarm handoff: `run-20261130T093349397Z`, exit 0; limit: `run-20261130T093518861Z`, ожидаемый exit 1.
- Оба swarm fingerprint неизменны; собрано 13 session traces.

Артефакты:

- [`SPEC.md`](SPEC.md);
- [`PLAN.md`](PLAN.md);
- [`plan-review-report.md`](plan-review-report.md);
- [`code-verification-report.md`](code-verification-report.md);
- [`c11-smoke/`](c11-smoke/) — логи, run artifacts и session traces.

## Следующий шаг

1. Prompt hardening stack planner завершён в рабочем дереве: runner-owned
   `SPEC.md`, `PLAN.md`, `plan.json` исключены из diff и критериев чистоты git.
2. Отдельная SPEC для `workspace.path`, `budget.maxCost/maxSteps` и runtime
   `reports_to`; до подтверждения SPEC план и код не начинаются.

## Решения не делать в этой задаче

- Legacy `build/fix/audit` не переводятся на structured verdicts без opt-in.
- Не добавляется generic config-driven pipeline constructor.
- `workspace.path`, `budget` и runtime `reports_to` вынесены в отдельную задачу.
- Peer-to-peer coding swarm, DAG/joins, sandbox и автоматические commit/push не входят в scope.
- HungerG исключён из controlled live runs.
