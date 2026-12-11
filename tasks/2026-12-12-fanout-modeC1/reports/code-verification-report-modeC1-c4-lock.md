# Verification: C4 fan-out C1 — project lock, секвенция, машина состояний набора (§1.1)

VERDICT: pass
Defect class: none

## Проверки (команда → exit → число)

| Команда | Exit | Результат |
|---|---|---|
| `node --import tsx --test src/__tests__/v2/plan-board.test.ts` | 0 | tests 19, pass 19, fail 0 |
| `node --import tsx --test src/__tests__/v2/board.test.ts src/__tests__/v2/board-graph.test.ts src/__tests__/v2/lock.test.ts` | 0 | tests 97, pass 97, fail 0 |
| `npm run typecheck` | 0 | `tsc --noEmit` без вывода |
| `node --import tsx /tmp/opencode/c4probe/probe-main.mts` (независимые пробы A–D, temp-доски) | 0 | см. карту ниже |
| `git status/diff` по C4-области | 0 | `lock.ts` — одна строка union; `board.ts`/`team.ts` не изменены (пустой diff) |

## Карта угла DoD ↔ evidence

| Пункт | Evidence |
|---|---|
| Секвенция parse→probe→lock→check→apply, finally close→release (PLAN C4 шаги 1–8) | plan-board.ts:457-471 parse до board; 477-517 probe (readonly, close в finally 490-494) до лока; 505 acquire; 517 writable open после лока; 518 checkAdapterState; 524 apply; 548-555 finally close→release |
| Гонка двух adapter: check/create неразделимы под локом; probe до лока не создаёт окно | Проба A: два процесса параллельно на одной temp-доске → 1 ok, 1 `run_busy` с owner в сообщении; задач ровно 3, mapping-файл ровно 1. Статика: probe несёт только teamId, а `checkAdapterState` под локом перечитывает команду (plan-board.ts:148) и её статус active (:155) — закрытие команды между probe и lock ловится отказом |
| `run_busy` при живом локе, 0 задач | Сьют: «refuses while a live project lock exists» (owner `other-run-1` в сообщении, задач 0); проба A (живой конкурентный процесс) |
| §1.1 строка 1 `created` / same-hash refusal, включая после cancel всех | Сьют: «refuses a second run with the same hash», «same hash is refused even after all tasks are cancelled» — статусы до/после неизменны |
| §1.1 строка 2 `stale-live`: foreign partial после crash → отказ, 0 новых | Сьют: «refuses a foreign partial set left by a crash» (2 чужих backlog-marker → `stale-live`, задач по-прежнему 2) + «refuses a changed plan while old tasks are live» |
| §1.1 строка 3 `recover` | Сьют «recovers marker tasks left by the same-hash crash»; проба C: мёртвый lock (pid завершённого процесса) + same-hash backlog → lock перехвачен, marker `cancelled`, создано 3 backlog + mapping |
| §1.1 строка 4 `stale-partial` + done-remedy «новая команда» | Сьют: running marker → отказ с id; done marker → `stale_set`, «new team (--team-add)», 0 новых |
| §1.1 строка 5 `stale-terminal` (+ примечание: foreign done + own backlog → не recover) | Сьют «refuses a foreign done set»; проба B: чужой done-набор + свой backlog-marker нового hash → `stale_set`/`stale-terminal`, remedy «новая команда», задач 4→4 |
| §1.1 строка 6 `superseded` / строка 7 `absent` | Сьют: «allows a new hash after the old set is cancelled»; «checkAdapterState reports create for a clean team» |
| Команда не создаётся; board.db отсутствует → `not_found` без `.deus/fanout` | Сьют «missing or closed team…» (listTeams не вырос, fanout отсутствует); проба D: `not_found`, board.db нет, `.deus/fanout` нет, `.deus` нет вообще |
| Регрессии по lock/board | board/board-graph/lock 97/97 без изменения ожиданий; `RunKind += "fanout"` (lock.ts:17) — исчерпывающих switch по RunKind в src нет (grep); typecheck 0 |
| Scope C4 | git: изменены только `lock.ts` (union), новые `plan-board.ts` и тест; `board.ts`/`team.ts` не тронуты |

## Проходы F/G/H

- F (план): секвенция и таблица §1.1 реализованы в порядке приоритета 1→7 (plan-board.ts:216-294); лишнего скоупа нет.
- G (регрессии): внешние вызовы — только Board API и `acquireProjectLock`; контракты board/team не менялись; деградация при недоступной доске — `not_found` без записи (probe до лока, writable open не достигается).
- H (качество/безопасность): fail-closed на битых mapping; `linkSync` без перезаписи; compensations с evidence (сьют); секретов/отладочного мусора в диффе C4 нет.

## Что не удалось проверить и почему

- Реальный `kill -9` посреди `applyPlanToBoard` не симулировался: crash-окно воспроизведено эквивалентными marker-наборами и мёртвым lock (проба C) — переходы машины состояний те же.
- Взаимодействие с crash-guard `--team-run` — карточка C5a, вне скоупа C4; не проверялось.
- Гонка adapter vs живой `--team-run` не гонялась живым прогоном: покрыта статически (общий `acquireProjectLock`) и lock-сьютом 97/97.
- Файловые системы без hardlink (EPERM-путь lock.ts) — существующее поведение, в этом окружении не воспроизводилось.
