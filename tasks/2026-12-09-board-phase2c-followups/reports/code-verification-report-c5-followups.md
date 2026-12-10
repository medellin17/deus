# C5 (S5) mid-run fail-closed e2e — независимая верификация

- Репозиторий: `/mnt/disk-e/vibecoding/Project-Systems/deus`
- Карточка: PLAN.md §C5 (S5), Status `[x] done` (PLAN.md:148)
- Дата: 2026-12-10

## VERDICT: pass

Defect class: none

## Проверки

| # | Команда | exit | Ключевой итог / хвост |
|---|---|---|---|
| 1 | `git status --porcelain` | 0 | `M DESIGN-DECISIONS.md`, `M src/__tests__/v2/cli-team.test.ts`, `M src/__tests__/v2/team.test.ts`, `M src/v2/README.md`, `M src/v2/card-stack.ts`, `M src/v2/cli.ts`, `M src/v2/roles.ts`, `M src/v2/team.ts`, `?? PLAN.md`, `?? SPEC.md` |
| 2 | `git diff --stat` | 0 | 8 files, 468 insertions(+), 90 deletions(-) |
| 3 | `git diff -- src/v2/team.ts` | 0 | 5 хунков, 23+/4-, все — C1 (`assertStackAvailability` реальные id) и C2 (`modelFor` required + runtime-guard + комментарии). Ни одного хунка в `onUsageRecorded`/`completeSession`/`reconcileCardUsage`/`budget`/планировщике |
| 4 | `git diff -U3 -- src/__tests__/v2/team.test.ts` | 0 | В C5-скоупе только новый блок `fails closed after a session when team.json becomes unwritable` (+65 строк); остальные изменения файла — механическое `modelFor` (C2) и тесты C1/C4 |
| 5 | `git show HEAD:src/__tests__/v2/team.test.ts` (старый тест) | 0 | Тело `does not open the next session when team.json cannot be written` побайтно совпадает с рабочим деревом; единственное отличие — добавленный `modelFor` (C2) |
| 6 | `node --import tsx --test --test-name-pattern="fails closed after a session when team.json becomes unwritable" src/__tests__/v2/team.test.ts` | 0 | tests 1, pass 1, fail 0 (81.7 ms) |
| 7 | `node --import tsx --test --test-name-pattern="does not open the next session when team.json cannot be written" src/__tests__/v2/team.test.ts` | 0 | tests 1, pass 1, fail 0 |
| 8 | `node --import tsx --test src/__tests__/v2/team.test.ts` | 0 | tests 203, suites 19, pass 203, fail 0 |
| 9 | `npm run typecheck` | 0 | `tsc --noEmit`, без вывода (0 ошибок) |
| 10 | `npm test` | 0 | tests 1168, suites 163, pass 1168, fail 0 |
| 11 | `grep -n "\.only(\|\.skip(\|setTimeout" src/__tests__/v2/team.test.ts` | 0 | Совпадения только на строках 1749/1795 — другие, более поздние тесты; в C5-блоке (788–851) `setTimeout`/`sleep` нет |

## A5 ↔ evidence

| A5 пункт | Evidence |
|---|---|
| Две stack-карточки в одном team-run | `team.test.ts:791-792` — два `createStackTask`, `runId="run-c5midfail"`, `maxParallel:1` |
| Bootstrap `team.json` успешен | Саботаж внутри `executor.run` на первом `discover`; перед саботажем `assert.ok(fs.statSync(teamFile).isFile())` (`:806`). Bootstrap (`team.ts:3300-3307`) прошёл — иначе run бросил бы `invalid_checkpoint` до сессий и тест не дошёл бы до `calls.length===1` |
| После первой сессии `team.json` неwritable | `:804-809` — удаление `team.json` и `mkdir` на месте файла из executor; atomic rename (`team-state.ts:217-226`) после этого падает. Саботаж стоит в начале первой сессии, а не после её завершения (см. наблюдения), но единственный team-write за сессию — reconciliation в `onUsageRecorded` |
| Ровно одна сессия | `assert.equal(calls.length, 1)` (`:820`); `calls` наполняется `stackFullExecutor` на каждый `step.id`; тест зелёный |
| Вторая карточка не стартует / не claim-ится | `:829-837` — board-статус second не `claimed`/`running`/`done`, `cardFile(second)` отсутствует. Код: `budget.stop` (`team.ts:1807`) до throw; в `pool`-колбэке `blockedReason()` проверяется до `runTask`/claim (`team.ts:3339-3360`), поэтому claim не вызывается |
| `invalid_checkpoint`-путь от `onUsageRecorded` | `team.ts:1804-1808`: reconcile → `budget.stop` → `throw TeamError("invalid_checkpoint", reason)`; внешний per-card catch `team.ts:2081-2084` → `fail(reason,"error")`. Тест: `firstResult.status==="error"` + `/cannot persist cost reconciliation/` (`:822-827`). Строка производится только на `team.ts:1806` (в `beforeSession` статус был бы `blocked`) |
| `card.json` complete-ledger как audit | `completeSession` (`card-stack.ts:780-828`) пишет `updateCard` до `onUsageRecorded`; тест `:839-844` читает валидный `card.json` и находит `usage[].state==="complete"` |
| `team.json` без частичной записи | `writeTeamRecord` — tmp+rename (`team-state.ts:217-226`); при каталоге на месте файла запись невозможна. Тест `:847`: путь в конце всё ещё каталог, т.е. ни одна запись не заменила/не создала `team.json`. Остаточный `team.json.tmp` тестом не проверяется (это не `team.json`; см. наблюдения) |
| `done` ни у одной карточки | `:845` `firstCard.status !== "done"`; `:849-850` `board.list({teamId}).filter(done).length === 0` |
| Старый pre-first-session тест зелёный | Прогон #7: 1 pass; диффом не изменён, кроме `modelFor` (C2) |
| Fail-closed не ослаблен | `git diff -- src/v2/team.ts` содержит только C1/C2-хунки (см. #3); C5 не добавил production-правок; новый тест только читает/ломает файл в temp-repo |

## Наблюдения (не дефекты)

1. **Тайминг саботажа.** SPEC L6 говорит «первая сессия завершается; перед `onUsageRecorded` team.json становится неwritable». Тест ломает файл в начале первого `discover`-шага. Эквивалентность сохраняется: между стартом сессии и `onUsageRecorded` team.json не пишется (`completeSession` пишет только `card.json`), а падение происходит именно в reconciliation завершившейся сессии (`calls===["discover"]`, reason — `cannot persist cost reconciliation`). Тест доказывает целевой путь, но не «team.json сломался после возврата executor».
2. **Код ошибки не ассертится напрямую.** `TaskRunResult` не несёт `TeamError.code`; внешний catch превращает throw в `status:"error"` + message. Уникальность message (`cannot persist cost reconciliation` только на `team.ts:1806`) привязывает тест к `invalid_checkpoint`-throw. Прямой проверки `error.code==="invalid_checkpoint"` нет и без изменения контракта результата быть не может.
3. **`team.json.tmp` после неудачного rename остаётся** (полный, не частичный, файл); читатели (`readTeamRun`) его не видят. Поведение `writeTeamRecord` не менялось C5.
4. **`reconcileCardUsage` мутирует in-memory ledger до `persistRun`** (`team.ts:3190-3229`); при отказе записи состояние в памяти уже сдвинуто, но run останавливается — следующая сессия не стартует.
5. **Финальный `persistRun(undefined, final)` в конце run игнорирует ошибку** (`team.ts:3556`) — pre-existing, C5 не трогает; инвариант 6 касается открытия следующей сессии/карточки, а не финальной сводки.

## Не проверено

- Live/paid прогон — запрещён SPEC §11 и условиями задачи.
- Полная изоляция C5 от C1–C4 внутри `team.test.ts` возможна только по смыслу блоков (C2 `modelFor`-правки механические); производственный `team.ts` отделён по хункам однозначно.
- `npm test` run #10 включает все тесты, но live/сетевые сценарии в нём отсутствуют по устройству набора.

## Итог

C5 выполнена: новый mid-run e2e-тест существует, детерминирован (без sleep), ломает `team.json` после успешного bootstrap и внутри первой сессии, падает по `invalid_checkpoint`-пути `onUsageRecorded`, фиксирует одну сессию, отсутствие claim/старта второй карточки, complete-ledger в `card.json`, отсутствие `done` и отсутствие записи `team.json`. Старый pre-first-session тест не изменён по существу и зелёный. `src/v2/team.ts` в C5 не менялся; ослабления fail-closed нет.
