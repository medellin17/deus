# Runtime P1 — R4 integration verification

> Дата: 2026-11-29.
> Карточка: R4 «Интеграция, evidence и документация».
> SPEC: `SPEC.md` (approved).
> План: `plan-10-runtime-p1-2026-11-28.md` §7.
> Режим: `code-verifier` + последовательные Spec/Standards проходы. Субагенты не вызывались по просьбе пользователя.

## Evidence

| Команда / сценарий | Exit | Результат |
|---|---:|---|
| `npm run typecheck` | 0 | успешно |
| `npm test -- --test-reporter=dot` | 0 | **496/496** |
| `node --import tsx --test src/__tests__/v2/http-socket.test.ts` | 0 | **2/2** |
| `git diff --check` | 0 | без whitespace-ошибок |
| `npm run v2:smoke -- --model opencode-go/hungerg-free` | 0 | `smoke: ok` |
| team `--max-cost 0` из `deus.json` | 1 | `--max-cost 0 starts no work`; sessions 92 → 92 |
| team `unknown/model --max-cost 0.1` | 1 | unknown model; sessions 92 → 92 |
| team `hungerg-free --no-max-cost --team-parallel 2` | 0 | 2 merged, 2 done, review/blocked/errors/waiting = 0 |

## Live team smoke

Временный репозиторий: `/tmp/opencode/deus-runtime-p1-smoke-K762Gd` (удалён после проверки).
Run: `run-20261129T114759900Z`.

- Две независимые задачи: `bt-607d74cc58fd` → `a.txt=alpha`, `bt-abe0101a0ba8` → `b.txt=beta`.
- Обе завершились `done`; ветки и merge commits созданы, post-gate passed.
- Проверка после run: содержимое файлов точное, `git status --porcelain` пуст, `.deus/run.lock` отсутствует.
- Сессии run:
  - `ses_dd8ddd29cffereRMAG7PAgf12l`;
  - `ses_dd8ddd29bffeTlmAD7E7si593p`.
- `cost=$0.0000` для `hungerg-free`; ложного `step timed out` не было.

## Concurrency / socket evidence

- Async gate heartbeat/concurrency tests зелёные.
- Реальный локальный HTTP server принимает соединение и не отвечает; настоящий `OpenCode.make` выходит по deadline, socket закрывается, project lock снят.
- Subprocess с молчащим `Service.discover()` выходит по deadline.
- Wake deadline/lease/outbox failure tests зелёные.

## Spec Axis

- A1–A3: async gate, real HTTP deadline, abort boundaries покрыты unit/socket tests.
- A4–A8: unknown/free/legacy/retry/planner/advisor/resolver/team cost paths покрыты тестами; live cap0 и unknown model не создали сессий.
- A9–A11: typecheck, 496 тестов и `v2:smoke` зелёные.
- A12: live team smoke 2/2 done, lock отсутствует.
- Board schema не менялся; Runtime P1b явно вынесен в остаточный долг.

## Standards Axis

- Масштаб диффа соответствует R1–R4: runtime, tests, invariants и docs; новые зависимости не добавлены.
- Cost state имеет один источник истины (`costKnown`/`priorCostKnown`), cleanup/budget состояния принадлежат одному runner.
- Timeout/unknown/budget failures наблюдаемы в логах, artifacts и exit codes.
- Early team cost-stop сохраняет branch/worktree/review evidence.
- Документация обновлена: `src/v2/README.md`, `SYSTEM_INVARIANTS.md`, `DESIGN-LONG-HORIZON.md`, `.context/next-steps-deus.md`, workspace `Project-Systems/INDEX.md`.

## Остаточные Minor / follow-up

- Замер request rate именно на `parallel=8` не выполнялся; оптимизация followUp transcript polling остаётся наблюдением, а не blocker P1.
- Durable wake cost states, exactly-once crash protocol и process-tree kill checks остаются Runtime P1b/non-goals.

## Итог

**Runtime P1 реализован и верифицирован в рабочем дереве.** Следующая задача —
`tasks/2026-11-29-deus-orchestration/SPEC.md` (после PLAN + независимого review).
Коммит и push не создавались.
