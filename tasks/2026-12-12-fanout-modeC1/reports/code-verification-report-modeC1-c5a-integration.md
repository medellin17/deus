# C5a fan-out C1 — независимая верификация (угол: точка guard в `--team-run` + интеграция)

VERDICT: pass
Defect class: none

## Проверки (команда → exit → число)

| Команда | Exit | Итог |
|---|---|---|
| `node --import tsx --test src/__tests__/v2/plan-board-guard.test.ts` | 0 | tests 14, pass 14, fail 0 (10 pure + 4 integration) |
| `node --import tsx --test --test-name-pattern="team-run integration" src/__tests__/v2/plan-board-guard.test.ts` | 0 | tests 4, pass 4, fail 0 |
| `node --import tsx --test src/__tests__/v2/team.test.ts src/__tests__/v2/cli-team.test.ts src/__tests__/v2/board-graph.test.ts` | 0 | tests 289, pass 289, fail 0, 35 suites |
| `npm run typecheck` | 0 | `tsc --noEmit` без ошибок |
| `git diff -- src/v2/team.ts` | 0 | ровно +8 строк: import `detectPartialPlanSet` + guard-блок (комментарий + 2 строки кода) |
| `git diff -- src/v2/board-ready.ts` | 0 | 0 строк — ready-предикат не тронут |

## Карта угла (точка вставки + интеграция) ↔ evidence

1. **Точка вставки по коду — после lock/recovery, до первого claim/worktree.**
   `team.ts:2894` `acquireProjectLock` → `:2905-2948` recovery/crash-note
   (`recoverRunningTasks`, `clearCrashMarker`) → `:2954-2955` guard
   (`TeamError("partial_set")`) → `:2959` `worktreeStatus` → `:2982+` baseline.
   Единственные `board.claim` — `:1600`/`:2170` (вызываются позже, в run-цикле).
   Grep: ровно один вызов `detectPartialPlanSet` в prod-коде (`team.ts:2954`).
   Guard-модуль не импортирует `team.ts` (циклов нет).
2. **Simulated crash (marker без mapping) → reject `partial_set`, 0 executor, статусы неизменны.**
   Интеграционный тест `refuses a partial set left by a simulated crash before any claim`:
   счётчик executor == 0, статусы до/после равны. Тест идёт в non-git temp-каталоге,
   поэтому `partial_set` (а не `not_git`) доказывает отказ до `worktreeStatus`.
3. **Stale lock с мёртвым pid не маскирует.** `run.lock` с pid завершившегося
   `spawnSync` → `acquireProjectLock` делает takeover, recovery отрабатывает,
   guard всё равно отказывает `partial_set`, executor 0, статусы неизменны.
4. **Adapter-recovery после отказа снимает guard; второй запуск проходит guard.**
   `runPlanBoardAdapter` отменяет backlog-маркеры, создаёт полный набор + mapping →
   `detectPartialPlanSet` ok; второй `runCodingTeam` доходит до `worktreeStatus`
   и останавливается на `not_git` (non-git temp) — т.е. guard пройден, executor 0.
   Полный team-run после recovery — зона C6 по плану, здесь не требовался.
5. **`--resume` не обходит.** Тот же partial + `resume:true` → `partial_set`
   до baseline (non-git каталог ⇒ отказ именно guard'ом, не `not_git`), executor 0,
   статусы неизменны. В коде guard безусловен относительно `options.resume`.
6. **Обычные наборы без marker'ов и C15 parity неизменны.** Регрессия 289/289 —
   включая `team.test.ts` (обычные наборы), `cli-team.test.ts`, `board-graph.test.ts`;
   `board-ready.ts` в диффе 0 строк; дифф `team.ts` не касается `planTeamTasks`/ready.
7. **Exit 1.** `TeamError("partial_set")` (`team.ts:2955`) → общий CLI-catch
   `cli.ts:2487-2489` (`error: <code>: <msg>`, `return 1`). Lock при броске
   освобождается в `finally` (`team.ts:3729-3737`) — кодом; живой spawn CLI не гонялся.

## SPEC/PLAN соответствие

- PLAN C5a «Что» (одна точка после lock+recovery, до worktree/baseline/claim;
  `TeamError partial_set`; `--resume` не обходит; ready/граф не меняются) — выполнено.
- SPEC §8 crash-окно (partial любого hash → отказ до claim, сообщение направляет
  сначала в adapter; освобождение lock не маскирует) — выполнено (пункты 2-4 выше).
- Scope creep по этому углу не выявлено: tracked-правка карточки — только `team.ts` +8.

## Что не удалось проверить и почему

- Полный `npm test` не запускался — карточка задаёт точечные suites выше; все они прогнаны.
- Живой CLI-spawn `--team-run` не выполнялся (нужен OpenCode-клиент); exit-1 путь
  подтверждён чтением `cli.ts:2487-2489`, а не исполнением.
- Полный прогон recovered-набора — C6 (по PLAN), вне этого угла.
