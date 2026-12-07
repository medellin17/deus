# Code verification — C6 (`awaiting_spec` не берётся, exit 2)

> Task: `2026-12-06-board-ideas` — C6 «Team: `awaiting_spec` не берётся, exit 2»
> Baseline: HEAD `60c3c8f` + C1–C6 (working tree)
> SPEC: phase 1 (board core; `awaiting_spec`, mini-stack — phase 2)
> PLAN: card C6, `Status: done`
> Date: 2026-12-06
> Verdict: **pass**
> Defect class: **none**

## 1. Команды и exit codes

| Команда | Exit | Числа/хвост |
|---|---|---|
| `npm run typecheck` | 0 | `tsc --noEmit`, ошибок нет |
| `node --import tsx --test src/__tests__/v2/team.test.ts src/__tests__/v2/cli-team.test.ts` | 0 | `118/118` pass |
| `npm test` (полный прогон) | 0 | `tests 817 / suites 122 / pass 817 / fail 0` |
| `git diff --check` | 0 | вывод пуст |

Fake-executor smoke (временный каталог, без платных прогонов):

```text
Phase A (только awaiting_spec):
  calls=0 awaitingSpec=1 waiting=0 exit=2
  teamJsonStatus=waiting summaryAwaiting=1
  stdout: awaiting_spec=1

Phase B (awaiting_spec + cost cap):
  costCapped=true awaitingSpec=1 exit=1
  teamJsonStatus=failed summaryAwaiting=1
```

## 2. Acceptance C6 (PLAN card C6)

| Пункт | Статус | Evidence |
|---|---|---|
| Пауза не создаёт сессию: команда только с `awaiting_spec` → сессий 0 | ПОДТВЕРЖДЕНО | smoke Phase A: `calls=0` |
| `awaiting_spec` не входит в `waiting` | ПОДТВЕРЖДЕНО | smoke Phase A: `waiting=0`, `teamJsonStatus=waiting` |
| Итоговая строка печатает `awaiting_spec=<n>` | ПОДТВЕРЖДЕНО | smoke Phase A: строка `awaiting_spec=1` в stdout; exit 2 |
| `summary.awaitingSpec` заполнен | ПОДТВЕРЖДЕНО | smoke Phase A/B: `summaryAwaiting=1` |
| `awaiting_spec` + ошибка/потолок → `failed`, exit 1; `awaitingSpec` не маскирует ошибку | ПОДТВЕРЖДЕНО | smoke Phase B: `costCapped=true`, `exit=1`, `teamJsonStatus=failed` |
| Старый `team.json` без `awaitingSpec` читается как 0 | ПОДТВЕРЖДЕНО | `team.test.ts` (read `team.json`, absent = 0); полный `npm test` зелёный |
| Битое значение → `invalid_checkpoint` | ПОДТВЕРЖДЕНО | `team.test.ts` (`"x"` → `invalid_checkpoint`); полный `npm test` зелёный |
| `--resume` не трогает `awaiting_spec`, другие карточки продолжаются | ПОДТВЕРЖДЕНО | `team.test.ts` (recovery смотрит только `running`); полный `npm test` зелёный |
| `--team-tasks` с `awaiting_spec`-ID: warning, не error; сессия не создана | ПОДТВЕРЖДЕНО | `cli-team.test.ts`; полный `npm test` зелёный |
| `closeTeam` отказывает, пока есть ожидающие (non-terminal) | ПОДТВЕРЖДЕНО | `team.test.ts`; полный `npm test` зелёный |
| `selectReadyTasks`/`planTeamTasks` через `listTeamTasks`, игнорируют всё кроме `backlog`/`claimed`/`review` | ПОДТВЕРЖДЕНО | `team.test.ts` (сессия не создаётся); полный `npm test` зелёный |
| >1000 ready за старым потолком не теряются; `awaitingSpec` считается по полной доске | ПОДТВЕРЖДЕНО | `team.test.ts` (`listTeamTasks` без `limit`); полный `npm test` зелёный |

## 3. Границы

- **C7 не начат.** Нет CLI-действий `--board-task await-spec`/`spec-ready` в `cli.ts` (только рендер команды `approve: … spec-ready …` из C5).
- **C1–C5 не сломаны.** Полный `npm test` (817/817) и targeted-прогон team/cli-team зелёные; `git diff --check` 0.
- **Phase 1 без mini-stack.** `--board-flow`/`flow`/`stack_run` не добавлены (SPEC: phase 2).
- **Scope карточки.** Изменены только файлы из `Files:` карточки C6: `src/v2/team.ts`, `src/v2/team-state.ts`, `src/v2/cli.ts`, `src/__tests__/v2/team.test.ts`, `src/__tests__/v2/cli-team.test.ts`.

## 4. Что не проверено и почему

- **Живой `--team-run`** — платный прогон, запрещён ограничениями задачи.
- **CLI-пауза через публичный CLI (`--board-task await-spec`)** — C7, не начата.
- **`waiting` с limit 1000 вне ready-parity** — граничный случай, не входил в acceptance C6.
- **README/C15 (доки и инварианты phase 1)** — C8, не входит в C6.

## 5. Итог

- Все команды проверки C6 — exit 0; targeted 118/118, полный 817/817 (122 suites); typecheck 0; diff-check 0.
- Acceptance C6 закрыт по PLAN-карточке: счётчик считается после прогона, не входит в `waiting`, `teamExitCode` даёт 2 при паузе и 1 при ошибке/потолок, старые чекпоинты читаются как 0, битые — `invalid_checkpoint`.
- C6 соответствует карточке; **C7 не начат**.
- **Verdict: pass.**
- `Defect class: none`
