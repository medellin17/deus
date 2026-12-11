VERDICT: fail

# Точечное ревью переработанного PLAN.md — fan-out C1, guard crash-окна (C5a)

Объект: `SPEC.md` amended (active — confirmed; §4.8 вариант A, §8 п.6 crash-окна),
переработанный `PLAN.md` (§1.9, C5a, стыки C4/C6, §5–§7), прошлый отчёт угла
`.context/plan-review-c1-integration-r2.md` (FAIL, 1 Major). Углы contract/cards
(r2: pass) целиком не перепроверялись — только стыки с guard'ом. Каждое wiring-
утверждение C5a сверено с кодом по месту. HEAD `1f195c9`, дерево чисто кроме
untracked `SPEC.md`/`PLAN.md` (проверено `git status`).

## Таблица: Major r2 → статус

| Остаток Major r2 | Статус | Локализация |
|---|---|---|
| Crash adapter'а → следующий `--team-run` исполняет partial-backlog (fail-open) | **Закрыт**: guard после lock/recovery, до `worktreeStatus`/baseline/первого claim; отказ `partial_set` → exit 1; сценарий разобран по шагам ниже | PLAN §1.9 «Точка», C5a «Что»; код `team.ts:2893,2906-2947,2951`, claim'ы только `team.ts:1599,2169` (раунды после baseline), catch `cli.ts:2430-2433` |
| Recovery/stale-partial недостижимы после исполнения partial | **Не закрыт по букве §1.9**: fail-open больше нет, но определение partial в §1.9 не замыкается после успешного adapter-recovery — guard продолжит блокировать уже полный набор (новая `[Major]` №1). Противоречит собственному инварианту §1.9 («повторный adapter снимает guard») и тесту C5a «recovery by the adapter clears the guard» | PLAN §1.9 «Partial-набор» п.2 vs C5a «Как» п.3; код `board.ts:1221-1246` (`list` без статуса включает `cancelled`) |

Итог одной строкой: механизм guard'а (точка, код ошибки, exit, lock-семантика)
корректен и fail-open окно закрывает; ломается семантика сравнения с mapping
после recovery. До кода нужен один точный фикс определения (см. F).

## Сценарий crash → следующий `--team-run` (шаги по коду)

1. Adapter создаёт задачи по одной (`backlog`, marker первой строкой `goal`),
   mapping пишется последним (C4 секвенция шаги 5–6). SIGKILL до mapping:
   компенсация не выполняется, остаются live `backlog`-маркеры одного `planHash16`,
   mapping-файла нет. `run.lock` принадлежит мёртвому pid.
2. Следующий `--team-run`: CLI открывает доску и делает discovery без claim'ов
   (`cli.ts:2375` — вызов `runCodingTeam`); внутри до lock — только чтения:
   `selectedStackTasks` (`team.ts:2795`), `planTeamTasks` (`team.ts:2804`;
   backlog-маркеры попадают в settings, `team.ts:769`, но это валидация без
   записи — комментарий `team.ts:746`), при `--resume` — загрузка checkpoint'а
   (`team.ts:2846-2875`, тоже чтение). Ни одного claim до lock.
3. `acquireProjectLock` (`team.ts:2893`): мёртвый pid → stale takeover,
   `tookOverStale=true`, crash-note (`lock.ts:417-421`, проверено в r2).
4. Recovery (`team.ts:2906-2907`): `recoverRunningTasks` перечисляет только
   `status='running'` (`team.ts:2526`) и переводит их в `blocked`
   (`team.ts:2555`). Backlog-маркеры partial-набора не трогает — именно та дыра
   r2. `recoverStackTasks` (`team.ts:2933-2938`, только при `cardStack`) —
   session-маркеры не затрагивает. Crash-note очищается (`team.ts:2942-2947`).
5. Guard вставляется после `team.ts:2947`, до `worktreeStatus`
   (`team.ts:2951`): lock держится, `board`/`projectDir` (`team.ts:2841`)/
   `options.teamId` (`team.ts:113`, обязательное поле) в скоупе — сниппет C5a
   (`team.ts` одна точка) компилируем как написан. `detectPartialPlanSet`:
   `listTeamTasks(board, teamId)` (экспорт `board-ready.ts:31`, чистый модуль
   без импортов — guard импортирует без цикла; `team.ts` не импортирует сам),
   группировка `flow=session` по `parseMarker`, `readTeamMappings` пуст →
   live-группа без mapping → finding.
6. `throw new TeamError("partial_set", …)` (код — `string`, `team.ts:101-109`,
   union расширять не нужно) → `finally` в `runCodingTeam` освобождает lock →
   CLI catch (`cli.ts:2430-2433`) печатает `error: partial_set: …`, exit 1.
   Executor не вызывался (claim/сессии — `team.ts:1599,2169`, недостижимы),
   статусы не менялись (recovery на backlog — no-op). Отказ срабатывает именно
   здесь — до первого claim, как требует SPEC §4.8.
7. `--resume` идёт тем же путём (`team.ts:2846` чтение checkpoint'а до lock →
   тот же try после lock; ветка resume-recovery `team.ts:2908-2917` только
   сужает recovery до своего runId) — отдельной точки входа мимо guard'а нет.
   Тест «resume с partial» конструктивен: resume без checkpoint'а просто
   продолжается от доски (`team.ts:2859-2862`), guard бросает до baseline.

## Сверка стыков C5a с кодом (подтверждено)

| Заявлено в плане | Факт в коде | Итог |
|---|---|---|
| Точка: после lock/recovery, до `worktreeStatus`/baseline/claim (§1.9, C5a) | `acquireProjectLock` `:2893`, recovery `:2906-2947`, `worktreeStatus` `:2951`; claim'ы только `:1599,:2169` в воркерах раундов | OK: единственное окно вставки `:2948-2950` |
| Код `partial_set`, exit 1 (`cli.ts:2430-2433`) | `TeamError.code: string` (`team.ts:103`); catch печатает `error: <code>:` и `return 1` | OK, union не нужен |
| Guard не импортирует `team.ts`; `listTeamTasks` доступен оболочке | `listTeamTasks` живёт в `board-ready.ts:31-36` (чистый, без импортов), источник — структурный `{list}`; `Board.list` (`board.ts:2221-2246`) без статуса возвращает все статусы без молчаливого limit | OK: цикла нет, список полон |
| Stale-lock тест по образцу `team.test.ts:2229-2243` | Образец точен: `spawnSync`-dead-pid в `run.lock`, `calls.length === 0` (`team.test.ts:2237-2251`) | OK |
| «git не нужен: отказ до `worktreeStatus`» (C5a интеграция) | До guard'а git не вызывается (чтения доски + lock + recovery по `running`); `branchesMatching` внутри recovery вызывается только при running-задачах | OK (тесту нужны только непустые `checks` — `team.ts:2785` — и валидный runId) |
| Откат C5a: `rm` guard+теста, `git checkout -- team.ts` | Других tracked-правок C5a не требует: `readTeamMappings` остаётся в C4 и нужен adapter'у; docs C8 пишутся позже C5a | OK на своей точке коммита (§6 п.4) |
| Владение: `readTeamMappings` в C4, guard только читает через неё | C4 экспортирует ровно эту функцию (`PLAN` C4 «Что»); C5a зависит от C3/C4 (§2), C6 — от C5a; guard сам ошибок не бросает, доску не пишет | OK, циклов импортов не возникает |

## Проходы (точечно, стыки guard'а)

**0.** SPEC §4.8/§8.6 покрыты C5a по всем пунктам, кроме recovery-петли (Major
№1): SPEC требует, чтобы сообщение направляло к повторному adapter'у как к
рабочему пути, а §1.9 по букве этот путь не замыкает.

**A.** Новых вводов/привилегий нет: guard только читает доску и mapping-файлы
команды; marker-формат — внутренний namespace adapter'а. Ручная задача с
подделанным marker'ом запирает прогон (fail-closed, операторское пространство).

**B.** Зависимости C5a → C3 (`parseMarker`) / C4 (`readTeamMappings`) объявлены;
отсутствие `.deus/fanout/<teamId>/` обязано давать пустые mappings/problems —
это уже вынуждено первой C4-проверкой состояния `absent` в том же коде.

**C.** TOCTOU guard'а закрыт lock'ом (живой adapter исключён до чтения);
recovery-перед-guard порядок корректен: running-маркеры partial блокируются
recovery в `blocked` (live) и всё равно ловятся guard'ом.

**D.** Откат полный (см. таблицу). Наблюдаемость: `partial_set` с hash16/ids —
в stderr, exit 1; `team.json` до baseline не пишется.

**E1.** Тесты C5a покрывают симулированный crash (состояние после crash
тождественно ручной фикстуре: backlog-маркеры без mapping), stale-lock и
resume. Пробел — только кейсы равенства после recovery (Major №1) и done-remedy
(Minor №2).

**E2.** Scope: guard безусловен и не гейтится конфигом — по букве SPEC §4.8;
расширений против §5 нет. Olfactory-замечание про `mode!=C1` — Minor №1.

**E3.** Сложность честна: один модуль + одна точка в `team.ts`, deletion test
(§1.6) проходит. Дефект — только предикат равенства в §1.9.

## F. Сводка находок

`[Major] | §1.9 «Partial-набор» п.2 (и C5a «Что»: «с несовпадающим множеством taskId») | Множество marker-задач группы включает cancelled, поэтому после любого успешного adapter-recovery guard блокирует полный набор навсегда | Почему важно` — Recovery по C4 сначала отменяет backlog-маркеры старого набора, затем создаёт новый набор с тем же hash16 и пишет mapping с taskId только нового набора. Старые задачи остаются в доске как `cancelled` с тем же marker'ом и попадают в `listTeamTasks` (статусного фильтра нет, `board.ts:1230-1244`). Группа по hash16 = cancelled-предшественники + live-новый набор; множество mapping ≠ множеству группы → `incomplete_mapping` → `partial_set`. Итог: crash → guard отказал → оператор повторно запустил adapter → adapter успешно восстановил набор → следующий `--team-run` снова `partial_set`, а повторный adapter упирается в row1 §1.1 (mapping этого hash уже есть). Команда заперта для этого hash до cancel'а нового набора и смены байтов плана. Это прямо противоречит инварианту §1.9 («повторный adapter снимает guard (recovery-путь замкнут)») и собственному интеграционному тесту C5a «recovery by the adapter clears the guard» — по букве §1.9 этот тест не может пройти. Фикс до кода — одно предложение в §1.9/C5a: равенство сравнивать с marker-задачами группы **кроме `cancelled`** (done+live): тогда recovery (cancelled исключены) проходит, прерванный полный набор (часть `done`, часть `backlog`, mapping полон) тоже проходит, а partial без mapping по-прежнему блокируется. Этим же предложением запинть семантику «оператор отменил одну задачу полного набора» (mapping включает отменённую → несовпадение → fail-closed отказ; выход — cancel остальных) и добавить unit-кейсы: (a) cancelled-предшественники + live-набор + mapping==live → ok; (b) done+backlog + полный mapping → ok.

`[Minor] | §1.9 «Сообщение» + C5a «Что» | Remedy guard'а при `mode != "C1"` ведёт в отключённый adapter: CLI-гейт C5 откажет `invalid_input` («adapter is disabled») | Почему важно` — Guard безусловен (по SPEC), а adapter работает только при `mode:"C1"`. Оператор, выключнший C1 при живом partial, получит `partial_set` с единственным действием «запусти adapter», который сам откажет. Тупик не необратим (cancel всех marker'ов снимает guard — закрытая группа игнорируется; либо вернуть C1), но ни remedy-текст, ни §1.9 этот выход не называют. Дописать вторую ветку сообщения/§1.9: «либо включите C1 и запустите adapter, либо отмените marker-задачи набора».

`[Minor] | C5a «Что»: `findPartialPlanSets(tasks, mappings)` | Сигнатура чистой функции не несёт `problems`, хотя правило §1.9 п.3 и unit-тест «invalid_mapping» требуют битых mapping'ов на входе | Почему важно` — Битый mapping не попадает в `PlanBoardMapping[]`, поэтому чистой функции неоткуда узнать `hash64` проблемы. Блокировка при этом сохраняется (группа без валидного mapping → `no_mapping`), расходится только reason/текст. Запинить тип параметра как `TeamMappingsRead` из C4 (или `{mappings, problems}`), чтобы reason-коды тестов были детерминированы.

`[Minor] | §1.9 «Сообщение» (done-remedy) vs C5a «Как» | Ветка сообщения «cancel из done невозможен, выход — новая команда» не имеет ни одного названного теста | Почему важно` — Unit-тесты C5a именуют `no_mapping`/`incomplete_mapping`/`invalid_mapping`, но не done-marker-remedy; интеграционных кейсов с `done`-маркером в живой группе нет. Детект done-присутствия в findings не специфицирован (поле `detail`?). Добавить unit-кейс: live-группа с одним `done` без mapping → finding, сообщение содержит remedy про новую команду.

## Допущения, на которых держится закрытие (ломаются при нарушении)

- Marker в первой строке `goal` неизменяем после создания задачи (API доски
  goal не редактирует) — иначе группа по hash16 рассыпается; подделка marker'а
  ручной задачей лишь запирает прогон (fail-closed).
- `readTeamMappings` на отсутствующем каталоге `.deus/fanout/<teamId>/`
  возвращает пустые списки, а не бросает (вынуждено состоянием `absent` в C4).
- Коллизия 16-hex префикса между разными планами не встречается вне ручной
  подделки; при встрече — fail-closed по правилу «>1 mapping».

## Вердикт

**План не готов к реализации** — fail-open окно r2 закрыто корректно и
проверяемо по коду, но определение partial в §1.9 по букве не замыкает
recovery-петлю (1 Major). До кода: исправить множество сравнения в §1.9/C5a
(кроме `cancelled`), запинтить cancel-семантику и добавить два unit-кейса из
Major №1; Minor №1–№3 — правки текста C5a той же карточкой. Остальное в
изменённых местах (точка вставки, `partial_set`/exit 1, resume, stale-lock
тест, откат C5a, владение C4/C5a) против кода подтвердилось.
