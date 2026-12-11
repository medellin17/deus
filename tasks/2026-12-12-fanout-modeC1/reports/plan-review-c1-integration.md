VERDICT: fail

# Ревью PLAN.md (fan-out C1) — угол: интеграция с доской/team-run и инварианты

Объект: `SPEC.md` (active — confirmed), `PLAN.md` §0/§1.2/§7-preflight и карточки C1–C9.
Метод: проход 0 (SPEC) + A–E3 в интеграционном угле + сведение F. Каждая точка
wiring из PLAN §0 сверена с кодом по месту (`файл:строка` — фактическое).
SPEC отсутствует не зафиксировано: SPEC есть, план его покрывает таблицей §4.

## Сверка wiring (§0 против кода)

| Точка из PLAN §0 | Факт в коде | Итог |
|---|---|---|
| `StackPlanCard` `stack-plan.ts:23-35`, `MAX_CARDS=8` `:4`, deps только на ранее объявленные `:96-109`, `kind?` `:130-135`, рендер `:165-186` | совпадает дословно | OK |
| `fanout` whitelist, `FANOUT_KEYS` `config.ts:207`, парсинг `:207-383`, `fanout.md:40` | `FANOUT_KEYS` (207), `parseFanout` (366-383), образец `parseFanoutPlan` (335-364) | OK |
| `createTask` `board.ts:511-573` | 511-570; per-call `write()` = `BEGIN IMMEDIATE` (410-412); deps валидируются same-team тотчас (527-538) | OK |
| `cancel` `:1059-1087` | 1059-1084; разрешён из `backlog/claimed/running/review/blocked/awaiting_spec` (1063); `done`/`cancelled` → `invalid_transition` | OK |
| `getTeamByName` `:432-441` | 432-441; исключает `archived`, предпочитает `active`; уникальность — partial index только на `active` (`store.ts:27-28`) | OK |
| порядок `priority DESC, created_at ASC` `:1242` | `board.ts:1242` в `list()`; тот же порядок в `board-ready.ts:52-57` | OK |
| writable-open создаёт `main` `:1470-1490` | `openBoard` 1470-1488, `ensureMainTeam` 384-395 вызывается на 1481 | OK |
| read-only probe `:1479-1485` | **неверная ссылка**: readonly-ветка — 1471-1477, бросает `BoardError("not_found")` (1474) при отсутствии `board.db`; строки 1479-1485 — это writable-ветка | **Minor M3** |
| `--team-run` → ready-предикат `team.ts:935-980`, `board-ready.ts` | `readyCandidate` 931-941 (`dependsOn` 935), `selectReadyTasks` 952-974; предикат `board-ready.ts:38-49` (все deps `done`) | OK |
| session-промпт `team.ts:884-930` (`title/goal/doneWhen`) | `promptFor` 884-929; goal включается дословно (905) — marker туда попадёт | OK |
| CLI-парсер `cli.ts:263+`, help `:170-235` | `parseArgs` 263, `printHelp` 174-261 | OK |
| диспетчеризация до `ensureDeusDir` `:2480` | `runBoardTask` 2479-2482 до `ensureDeusDir` 2517; там же team/board-команды | OK |
| `reportBoardError` `:1650` | определение на 1652; обрабатывает только `BoardError/CliInputError/CardCheckpointError`, прочие перебрасывает (1665); финальный catch в `main` печатает любой `code` (2941-2945) | **Minor M5** |
| `acquireFileLock` `lock.ts:272` | 272-365; CAS-steal через rename (218-258); **обязателен** `options.createBusyError` (77), takeover только при числовом живом `pid` (284-285) | **Minor M4** |
| Базовая линия HEAD `1f195c9` | `git rev-parse` = `1f195c9`, дерево чисто кроме untracked SPEC/PLAN | OK |

Подтверждено без замечаний: serial merge — `mergeLock` (team.ts:3029-3036)
вокруг merge+post-merge gate (1157), финальный гейт на baseline из `run.json`
(team.ts:2984-3005) adapter не трогает; A-verify после C не вызывается —
session-flow идёт в `promptFor`, stack-фильтр `selectedStackTasks`
(team.ts:1000-1005) session-задачи не берёт; C15 parity сохраняется по
построению (синтетика = обычный `depends_on`, предикат один); C16 не
ослабляется (Board — единственный писатель, `flow=session` по умолчанию,
board.ts:520); C12 не затрагивается (legacy-рендер без `files` байт-в-байт —
прецедент условной строки `kind`, stack-plan.ts:172); C17/C19 по коду не
ломаются (промпт планера меняется для всех одинаково, тест «byte-identical
without an accent» stack.test.ts:5112-5114 сравнивает builder с самим собой,
а не с фикстурой).

## Находки (F — сведение)

`[Major] | §1.4.10 + C4 «Lock» + C5 шаги 3–5 и §7 «Параллельные запуски» | Гонка двух adapter'ов: состояние проверяется на read-only probe ДО лока, а в `applyPlanToBoard` повторной проверки нет | Почему важно` — заявленный инвариант «два live-набора непредставимы» (SPEC §7) планом не обеспечивается. Сценарий: adapter A и B (разный hash) оба проходят `checkAdapterState` на probe («absent»), A берёт lock, создаёт набор, пишет mapping, отпускает; B берёт lock и создаёт второй живой набор, потому что его проверка состояния устарела. Lock-путь требует `teamId`, который известен только после lookup команды, — т.е. план в принципе не фиксирует порядок «lock → check → create» и не ре-тестирует состояние под локом на writable-доске. Тест C4 «refuses a live adapter lock» этот сценарий не ловит (проверяет только занятый lock). Фикс в плане: последовательность lock→(writable)check→create зафиксировать в контракте C4 (exploratory), тест «второй adapter с устаревшим probe после release первого получает отказ».

`[Major] | C4 компенсация + §7 «team-run и adapter одновременно — операторская ошибка» | Adapter не интерблокируется с живым `--team-run`: частично созданный набор виден раннеру, компенсация может не смочь отменить claimed/running | Почему важно` — утверждение §7 «набор создаётся между прогонами, доска консистентна (BEGIN IMMEDIATE)» верно только per-транзакция: каждая `createTask` коммитится отдельно (board.ts:525), первая карточка без deps сразу ready (`backlog`, board-ready.ts:45) и живой team-run её заклеймит и запустит платную сессию, пока adapter ещё создаёт остальные или компенсирует. Компенсационный `cancel` для `claimed/running` требует lead-актора или claim-token (`assertOwnerIfLive`, board.ts:1344-1374); актор adapter'а в плане не назван. Итог: при ошибке на 3-й задаче первая может уже выполняться — «ноль задач» из §1.2 недостижимо, а ошибка компенсации (один упавший cancel) в плане не специфицирована (прерывает ли остальных, маскирует ли исходную). Тот же пробел — recovery-тупик: marker-задача в `claimed` с истёкшим лизом отменяема только lead'ом (1363), операторский выход из `partial`-отказа не описан. Фикс: назвать актора (lead команды), компенсация — best-effort с продолжением и evidence-списком, и явно решить интерлок (например, отказ при живом project `run.lock`) либо честно задокументировать, что параллельный team-run — запрещённый режим с последствиями.

`[Major] | C6 проверка 3 | Утверждение «git log линеен (нет merge-коммитов с двумя родителями)» ложно для существующего пайплайна | Почему важно` — `mergeBranch` мержит через `git merge --no-ff` (gitflow.ts:252, вызов из team.ts:1165 под `mergeLock`): каждый card-merge — двухродительский коммит. Тест, написанный по плану буквально, упадёт на корректном поведении и будет соблазнять «чинить» team.ts, который план (§5) запрещает трогать. Фикс: ассерт на сериализацию — мержи идут строго по одному через mergeLock, порядок мержей = порядок завершения, каждый merge-коммит содержит ровно одну карточку; доказательство — журнал fake-executor под mergeLock / монотонный HEAD по шагам, а не отсутствие merge-коммитов.

`[Minor] | C5 «Как» | Не упомянута правка stray-guard `--team-name` | cli.ts:720-729: `--team-name` вне `--team-run/--team-add` → `CliInputError`. Без правки этого правила (добавить boardFromPlan-исключение) команда `--board-from-plan --team-name` всегда отклоняется парсером, и тест C5 «requires a team name» не может пройти. Образец в указанном диапазоне :690-800 есть, но шаг правки в «Как» отсутствует — у mechanical-карточки это discoveries на исполнении.`

`[Minor] | §0 + C5 шаги 3–5 | Read-only probe: неверная ссылка и неописанный жизненный цикл | Реальная ветка board.ts:1471-1477 бросает `BoardError("not_found")` при отсутствии board.db — кто ловит и добавляет подсказку `--team-add`, не сказано; верхний `finally` («close board», ед. число) не закрывает probe-хэндл перед writable `openBoard`. На writable-открытии дополнительно создаётся `.deus` и команда `main` (store.ts:436-443, board.ts:1481) — порядок probe→writable это маскирует только если probe-ошибка обработана. Уточнить строки и жизненный цикл обоих хэндлов.`

`[Minor] | C4 «Lock» | Контракт acquireFileLock недоописан | Обязательный `createBusyError` (lock.ts:77) и требование числового `pid` владельца для takeover (284-285) планом не названы; без `pid` мёртвый lock будет уважаться grace-период 60 с как unattributable. Указать образец (card-checkpoint.ts:578) и форму owner `{pid, ...}`.`

`[Minor] | C5 шаг 2 | Неоднозначность резолва пути плана | «путь относительно cwd» — process.cwd (как `--from-plan` резолвится в parseArgs, cli.ts:578) или projectDir (`--cwd`)? При раздельном запуске с `--cwd` это разные файлы. Зафиксировать по образцу `--from-plan`.`

`[Minor] | C4 checkAdapterState | Перечисление mapping'ов не специфицировано | Не сказано, как сканируется `.deus/fanout/<teamId>/` (все *.json? только свой hash?), что с `*.tmp`-остатками после crash при записи и с битым mapping'ом superseded-набора: fail-closed навсегда без описанного операторского выхода. Добавить правило перечисления и escape для битого evidence-файла.`

`[Minor] | C8 | C17- formulated инвариант не правится | invariants/fanout.md:7 утверждает «Unknown keys, including fanout.implement … are invalid_input» — после C1 это неправда. C8 добавляет C20, но не правит формулировку C17; останется doc-drift ровно в том файле, который C8 трогает. Дополнить шаг правкой C17.`

`[Minor] | C6 проверка 5 | Механика aggregate-провала не спроектирована | Финальный гейт пропускается при неизменённом HEAD (invariants/team.md C18 п.1): если обе карточки откатаны post-merge gate'ом, HEAD == baseline и гейт `skipped`, а не exit 1. Фикстуре нужен ≥1 успешный merge + поломка только в сумме; указать на существующие паттерны team.test.ts:3260+ («runs/fails the final gate…»).`

`[Minor] | C5 шаг 3 | Роутинг PlanBoardError не замкнут | `reportBoardError` (cli.ts:1652-1666) знает только Board/CliInput/CardCheckpoint ошибки; `PlanBoardError` долетит до общего catch `main` (2941-2945) и напечатается корректно — но только если хэндлер его не глотает в свой try/finally-паттерн runBoardTask. Одна строка в плане («печатать здесь, не через reportBoardError» или добавить ветку) снимает развилку.`

Классификация Type: C1/C2/C8/C9 `mechanical` — файлы и образцы названы, претензий нет.
C5 `mechanical` оптимистичен: решение о секвенции lock/check/probe (Major 1,
Minor M3/M5) — интеграционное, оно должно жить в контракте exploratory-C4,
а не собираться исполнителем внутри mechanical-C5; перенося решение в C4,
механичность C5 становится честной.

## Допущения, которые держат план (и ломаются при нарушении)

- Оператор не запускает adapter параллельно с `--team-run` и вторым adapter'ом
  — сейчас ничем не enforced (Major 1–2: секвенция lock→check и интерлок с
  run.lock не зафиксированы).
- `files[]` честны; ложная декларация ловится только merge/gate (SPEC §9) —
  при параллели по лжи финальный гейт C18 остаётся единственным стражем.
- Пересозданная команда того же имени не имеет живых задач старого набора:
  держится на том, что `closeTeam` требует терминальности (board.ts:454-465),
  а `archived` в коде недостижим (ни одного сеттера) — при появлении пути в
  `archived` с живыми задачами mapping-ключ по teamId даст два живых набора
  на одно имя.
- `nowIso()` — миллисекундная точность (board.ts:288-290); `priority` в плане
  страхует от tie-break'ов `created_at`, но при одинаковом priority у ручных
  задач команды порядок выбора между наборами недетерминирован — на
  корректность не влияет из-за deps, только на dispatch-порядок.
