# Deus agent policy runtime

status: done
completed: 2026-12-02
commits: f371859 (stack workspace/budget), c1730a4 (team parity, card ceiling, attempt artifacts), e09ca7c (docs navigation)

## Результат

- `workspace: <path>` — cwd сессии внутри `workDir`; `realpath` и вложенность проверяются до `session.create`, ошибка стоит $0.
- `workspace: read-only` на write-шаге — fail-fast; apply-resolver работает в `projectDir` через `inherit`.
- `budget.maxCost`/`maxSteps` действуют в stack и team; лимит агента накопленный, clamp к `--max-cost`, мягкий; unknown cost останавливает.
- `state.stack.agentUsage` пишется до перезаписи шага; `team.json.agentUsage` переживает `--resume` и продолжает счёт.
- Team parity: `workspace` ставит cwd в worktree задачи; read-only агент блокирует только свои задачи без сессии и без траты `maxSteps`.
- План из 9+ карточек — plan-дефект с одним `planLimitRework`, не падение; бюджет reviewer'а не тратится.
- Повторные попытки плана/ревью сохраняются как `*-attempt-N.md`; первый артефакт больше не перезаписывается.
- Документация: `INDEX.md`, сжатый `AGENTS.md`, `V1-ORCHESTRATOR.md`, C14, team/workspace/budget parity в `src/v2/README.md`.

## Evidence

- `npm run typecheck` — exit 0.
- `npm test -- --test-reporter=dot` — 738/738, fail 0, skipped 0.
- `git diff --check` — exit 0.
- Live smoke 2026-12-02, модель `opencode-go/deepseek-v4.1-flash`, суммарно ~$0.082:
  stack `succeeded` с двумя mechanical-карточками и реальными ценами в `agentUsage`;
  team: read-only задача `blocked` без сессии, workspace-задача влита из `services/api`.
- Doc audit 2026-12-02: drift не найден, 96 инвариантов Rule/Why/Check, сирот и битых ссылок нет.

Артефакты:

- [`SPEC.md`](SPEC.md);
- [`PLAN.md`](PLAN.md);
- [`code-verification-report.md`](code-verification-report.md);
- [`code-verification-team-parity.md`](code-verification-team-parity.md);
- [`live-smoke-team-parity.md`](live-smoke-team-parity.md).

## Следующий шаг

Отдельная задача «надёжность»: перенос глобального `--max-cost` через `--resume` в team и
approval-контракт `--approve-spec` (approval как факт раннера + видимые questions), затем
короткий live-матрикс на `implementer-local`: эскалация, budget stop и unknown price.

## Решения не делать в этой задаче

- Не переносить глобальный `--max-cost` между resume в team — вынесено в следующую задачу.
- Не менять `SPEC.md` при approval и не строить runtime-маршрут `reports_to`.
- Не добавлять ACL по путям: `workspace` — это cwd, а не песочница.
- Не трогать V1 и не начинать missions/DAG/Steward.
