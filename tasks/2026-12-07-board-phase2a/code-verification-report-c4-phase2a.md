# Code verification — C4 phase 2a (CLI `--board-flow`, `set-flow`, `reset-stack`, stack-cancel)

> Date: 2026-12-07
> Baseline: HEAD `9e1a07c` + uncommitted C1–C4 working tree
> Scope: `PLAN.md` C4 (§631–719), SPEC §3.4, §7.4, §8.2, §6.4, §11.6 (2a)
> Verifier: independent subagent, code not modified

## Verdict

**pass** — C4 соответствует карточке плана и SPEC §3.4/§7.4/§8.2 в пределах этапа 2a.

Defect class: none

## Executed checks (команда → exit → числа)

| # | Команда | Exit | Evidence |
|---|---|---|---|
| 1 | `npm run typecheck` | 0 | `tsc --noEmit`, вывода ошибок нет |
| 2 | `node --import tsx --test src/__tests__/v2/cli-board.test.ts` | 0 | `tests 60`, `pass 60`, `fail 0`, `duration_ms 20666` |
| 3 | `npm test` | 0 | `tests 895`, `suites 129`, `pass 895`, `fail 0`, `cancelled 0`, `skipped 0`, `duration_ms 25081` (лог `/tmp/opencode/deus-full-test.log`, `EXIT:0`) |
| 4 | `git diff --check` | 0 | вывод пуст |
| 5 | `node --import tsx src/v2/cli.ts --help \| grep -E "board-flow\|set-flow\|reset-stack"` | 0 | 3 строки: usage `set-flow … --board-flow session`, `--board-task <act> … set-flow … reset-stack`, `--board-flow <flow>  … session (stack/stack_strict: phase 2c)` |

Дифф C4: `src/v2/cli.ts` (+183/−…, 262 строки диффа), `src/__tests__/v2/cli-board.test.ts` (+404, 440 строк диффа); других файлов C4 не касалась (board.ts/store.ts/card-checkpoint.ts — C1–C3 в том же рабочем дереве). `git status` после прогонов не изменился: нет новых untracked/`M` файлов.

## Smoke (temp-проекты в `/tmp/opencode/c4smoke`, Board API через временный скрипт, без paid-сессий)

| Сценарий | Команда | Exit | Наблюдение |
|---|---|---|---|
| add default | `--board-task add --board-title t1 --board-goal g` | 0 | `task: bt-5d878411bff9`; в БД `flow=session`, `stack_run=NULL`, `user_version=7` |
| add `--board-flow stack` | add + `--board-flow stack` | 1 | `error: invalid_input: --board-flow stack is not enabled until phase 2c`; `.deus` не создан (только `.`/`..`) |
| add `--board-flow bogus` | add + `--board-flow bogus` | 1 | `--board-flow must be session, stack or stack_strict` |
| `--board-flow` без add/set-flow | `--board-flow session` (без `--board-task`) | 1 | `--board-flow is only valid with --board-task add or set-flow` |
| set-flow без доски | `set-flow --board-id bt-ghost --board-flow session` | 1 | `error: not_found: board is not created yet: …/.deus/board.db`; `.deus` не создан |
| reset-stack без доски | `reset-stack --board-id bt-ghost` | 1 | то же `not_found`; `.deus` не создан |
| cancel без доски | `cancel --board-id bt-ghost` | 1 | `not_found`; `.deus` не создан |
| set-flow на running stack | борд `running`, `stack_run=run-smoke…` | 1 | `invalid_transition: cannot change flow in status running with stack_run=…` |
| set-flow при существующем card | stack, `stack_run` set, `card.json` есть | 1 | `invalid_transition: card.json exists for stack run …; reset the stack before changing flow`; card не изменён |
| reset-stack на running | борд `running` | 1 | `invalid_transition: cannot reset a stack in status running` |
| cancel на running | борд `running`, card `running` | 1 | `invalid_transition: cannot cancel a stack card in status running`; БД `status=running`, `stack_run` цел, card остался `running` |
| cancel из backlog + card | борд `backlog` | 0 | `task: … status: cancelled`; card `status=cancelled`, `phase=discover` (фаза сохранена) |
| повторный cancel | тот же id | 1 | `invalid_transition: … status cancelled`; card остался `cancelled` (воскрешения нет) |
| cancel из blocked + битый card | card = `{not json` | 0 | `warning: card: … is not valid JSON; board cancellation succeeded`; борд `cancelled`, `stack_run` сохранён, битый файл не перезаписан |
| cancel из backlog без card | `stack_run` set, файла нет | 0 | `warning: card: card.json is missing; board cancellation succeeded`; борд `cancelled`, `stack_run` сохранён |
| cancel из awaiting_spec + card | борд `awaiting_spec` | 0 | борд `cancelled`, card `status=cancelled` |
| reset-stack из blocked + card | борд `blocked` | 0 | `status: backlog`, `stack_run: cleared`, `old card: /tmp/…/.deus/runs/run-smoke…/bt-…`; в БД `status=backlog`, `flow=stack`, `stack_run=NULL`; каталог `runs/<run>/<task>` на месте |
| read-only `--board` / `--board-graph` на пустом проекте | оба флага | 0 / 0 | `board: not created yet`; `.deus` не создан |

## Acceptance C4 по карточке плана

- `--board-flow` только с `add`/`set-flow` — ПОДТВЕРЖДЕНО (parse-проверка `cli.ts:647–659`, тест «rejects --board-flow outside add and set-flow», smoke).
- enum `session|stack|stack_strict`; значения вне enum → `invalid_input`, exit 1, задача не создана — ПОДТВЕРЖДЕНО (тест «rejects bogus and live stack flows before creating a task», smoke; `.deus` отсутствует).
- live `stack`/`stack_strict` → exit 1 до 2c, задача не создана — ПОДТВЕРЖДЕНО (те же тест/smoke; feature-флаг в CLI отсутствует, stack-карточки создаются только через Board API — как требует SPEC §11.1).
- `add` без флага → `flow=session`; с `--board-flow session` → `flow=session` — ПОДТВЕРЖДЕНО (тест «creates a session card …», smoke, чтение БД).
- `set-flow` read-only probe до writable-открытия: нет доски → `not_found`, `.deus` не создан; при `stack_run` + существующем `card.json` → `invalid_transition` без записи card — ПОДТВЕРЖДЕНО (тест «set-flow and reset-stack are not_found…», «set-flow refuses … while a card.json exists», smoke; card до/после одинаков).
- `set-flow` из `backlog` → успех `task: <id> flow: <flow>` + событие `task/flow-changed`; из `running` → exit 1 — ПОДТВЕРЖДЕНО (тесты «set-flow moves a backlog stack card back to session», «set-flow rejects a running stack card»).
- `reset-stack` из `backlog`/`blocked`: `stack_run=NULL`, `blocked→backlog`, событие `task/stack-reset`, старый каталог напечатан и не удалён — ПОДТВЕРЖДЕНО (тест «reset-stack clears the pointer from backlog and blocked…», smoke: каталог и `card.json` на месте, card не переписан).
- `reset-stack` из `running`/`awaiting_spec` → exit 1, без изменений — ПОДТВЕРЖДЕНО (тест + smoke).
- cancel stack-карточки: разрешены `backlog`/`blocked`/`awaiting_spec`; `running`/`claimed`/`review` → exit 1 до любых записей — ПОДТВЕРЖДЕНО (тест «cancel rejects running, claimed and review…» и smoke: БД и card не изменены).
- cancel: `card.status="cancelled"` через CAS, фаза не меняется, `usage` не меняется, `stack_run` сохранён — ПОДТВЕРЖДЕНО (тест «cancel writes the card cancelled…», smoke: `phase=discover`, `stackRun` прежний).
- card отсутствует/битый → warning, board-отмена успешна (audit) — ПОДТВЕРЖДЕНО (тест + smoke; битый файл не перезаписан).
- повторный cancel не воскрешает card — ПОДТВЕРЖДЕНО (тест + smoke).
- help/usage содержит `--board-flow`, `set-flow`, `reset-stack` — ПОДТВЕРЖДЕНО (grep + тест «lists the board actions and phase 2a flags in the help»).
- Exit-коды: успех 0, invalid input/transition/checkpoint 1 — ПОДТВЕРЖДЕНО всеми сценариями.

## Проход G — регрессии и контракты

- **Вызовы изменённого кода.** `Board.resetStack/setFlow` — новые методы C2, других вызывающих кроме C4 CLI нет (`grep` по `src/v2`). `card-checkpoint.readCard/writeCard/cardDirFor` — новые из C3; C4 использует read-only `readCard` и CAS `writeCard`, второго писателя `card.json` не появилось.
- **Контракты.** `Board.cancel`, `createTask`, `openBoard(readonly)` не изменены по сигнатурам (только `CreateTaskInput.flow?`). Cancel для `flow=session` сохраняет прежнее поведение: guard применяется только при `flow!=="session" || stackRun`, дальше — прежний `board.cancel(id, actor, token)`. Полный `npm test` (895) зелёный, включая phase-1 board/lead/CLI.
- **Поведенческое отличие (улучшение).** `--board-task cancel` без доски теперь падает на read-only probe (`not_found`, `.deus` не создан), а не создаёт доску; exit остаётся 1. Не нарушает SPEC §8.1 (наоборот, точнее).
- **Деградация.** Нет доски/задачи → `not_found`; битый/пропавший card → warning + успешная отмена; `CardCheckpointError` в `reportBoardError` даёт exit 1 с кодом, не stacktrace.
- **Скрытое состояние.** C4 не кэширует состояние: статус/flow/stack_run читаются из БД (probe), card — с диска; CAS-токен берётся из свежего read.
- **Один writer.** `Board` пишет только `board.db`, `card-checkpoint` — только `card.json`; CLI оркестрирует оба, как требует §6.1.

## Проход F/H — соответствие плану, качество

- Код вне карточки: C4 добавила только флаги/ветки разбора, `set-flow`/`reset-stack`/`cancel`, `probeTask`, `cancelCardWithCas`, `warnCard` в `cli.ts` + тесты. Рендер `--board` для stack-карточек (C10) не тронут, `spec-ready` остался phase-1 (`markSpecReady(id, actor)`), live stack-flow не включён — scope creep не выявлено.
- Отладочного мусора/TODO/`debugger` в диффе нет; новые `console.log` — только печать результата; warning идёт через `log()` → стderr (тесты это проверяют).
- Обработка ошибок: конкретные типы (`BoardError`, `CardCheckpointError`, `CardConflictError`), нет пустых catch — в `cancelCardWithCas`/`cancel` каждый catch либо повторяет CAS, либо печатает warning.

## Остаточный риск C3 и cancel-CAS (по заданию)

- `cancel` читает card read-only, затем `board.cancel` (одна транзакция БД), затем CAS-запись `status="cancelled"` с `expectFileHash` из снапшота. При конфликте — один re-read+CAS, второй конфликт → warning; бесконечного цикла нет.
- **«cancelled + card.running»**: путь записи не переводит card обратно в running; значение `status` только `"cancelled"`, остальные поля (включая `phase`) не меняются. Если card уже `cancelled`, запись пропускается. Воскрешения card кодом C4 не найдено.
- **Не атомарно между файлами**: kill процесса между `board.cancel` и записью card оставит `board.cancelled` + `card.running`. Это окно задано самим планом (порядок «сначала Board.cancel, затем CAS card»), а SPEC §6.4 запрещает `board.cancelled + card.running` только «после следующего safe boundary»; в 2a runner-а на припаркованных статусах нет. Фиксирую как остаточный риск для 2b/C8, не как дефект C4.
- Гонка держится на том, что при `backlog/blocked/awaiting_spec` card никто не пишет, кроме человека/resume; при конкурентном писателе возможен warning-путь (board отменён, card — как есть), что план прямо разрешает.

## Что не проверено и почему

1. **CAS-conflict re-read в `cancelCardWithCas`** — в тестах `cli-board.test.ts` нет сценария конфликта при cancel (только повторный cancel; `grep` по `conflict` в файле даёт лишь тест конфликтов флагов). Межпроцессную гонку в CLI не воспроизвести: функция не экспортирована, окно между read и `board.cancel` искусственно не расширяется. Логика прочитана, но её ветка «conflict → re-read» не исполнена ни тестом, ни smoke. Пункт плана «повторный cancel/CAS-conflict» покрыт только первой половиной.
2. **Kill между `board.cancel` и записью card** — не воспроизводил (нужен SIGKILL в узком окне); следствие разобрано теоретически.
3. **`cancel` с явным `--board-token` для live-статусов** — вне 2a (guard отсекает running/claimed/review для stack-карточек); phase-1 сессионный путь покрыт существующими тестами, отдельно не гонял.
4. **Live/paid прогоны и `flow=stack` в CLI** — намеренно не запускались: SPEC §3.2/§11.1 запрещает до 2c.
5. **`--board` рендер stack-карточек** — не проверялся по существу: это C10, в C4 не входит (в диффе рендер не менялся, тест help лишь проверяет отсутствие `stack_run` в help).

## Границы этапа

- C5–C12 в `PLAN.md` без `Status: done` (C1–C4 — `[x]`); `spec-ready` для stack-карточек, `card-stack`, team-маршрутизация, cost-reconciliation и C16 не начаты — scope creep не найден.
- Phase 1 не сломана: полный `npm test` 895/895, exit 0; read-only `--board`/`--board-graph` на пустом проекте дают exit 0 без `.deus`.

## Итог

C4 принимается для этапа 2a: все пункты карточки и acceptance §11.6 (2a) по CLI выполнены, проверки воспроизведены командами. Единственный незакрытый пункт — отсутствие теста на CAS-conflict при cancel (и невозможность межпроцессной проверки в этом окружении) — влияет на доказанность, не на наблюдаемое поведение; фиксируется как gap для C12/2b, не как дефект кода.
