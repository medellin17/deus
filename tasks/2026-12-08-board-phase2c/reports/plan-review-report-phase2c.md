VERDICT: fail

# Plan review — board phase 2c: cost + live evidence

> Дата: 2026-12-08
> Baseline: HEAD `352ad5c` (`chore(tasks): archive board phase 2b`), ветка `master`
> SPEC: [`SPEC.md`](../SPEC.md) — `Status: active — confirmed 2026-12-08`, OQ1–OQ7 решены
> PLAN: [`PLAN.md`](../PLAN.md) — 2c, карточки C1–C10
> Метод: проходы 0, A–E3 и F выполнены последовательно в контексте субагента
> `reviewer`; делегирования субагентам не было. Тесты не запускались, live/paid
> вызовы не выполнялись — ревью статическое, по SPEC/PLAN и чтению кода HEAD
> `352ad5c`.

## Итог

План не готов к реализации: **2 [Critical], 7 [Major], 4 [Minor]**.

Структурно план сильный: трассировка S1–S8 к C1–C10 полная, порядок карточек
линейный и без циклов, у всех карточек есть `Files`, проверки и Definition of
Done, `Type` всех карточек — `exploratory`, mechanical-карточек нет. Non-goals
SPEC §5 не нарушены, scope creep не найден, новых CLI-команд/флагов/exit-кодов
план не добавляет.

Блокируют именно деньги и live-гейт:

- **K1:** глобальный `--max-cost` не проверяется между сессиями внутри одной
  stack-карточки; `card-stack` получает `maxCost` только для clamp, а C6
  проверяет лишь per-agent budget. Карточка из многих ролей может уйти за cap.
- **K2:** обещанные «$0.5 максимум» в OQ1/§7.6/A10 не обеспечиваются
  семантикой §7.5 («не стартовать, если `knownSpent >= cap`»): сессия,
  начатая ниже cap, может завершиться выше него. Это дефект SPEC, а не только
  плана.

Плюс семь Major: двойной счёт прошлого ledger в C5, липкий `costKnown` при
resume, неопределённый writer-seam для `persistRun`, расхождение Q5-моделей
team/stack, потеря `result.cost` при отсутствии callback, зависимость
`flow=session` от невыбранной stack-карточки и неисполнимый bootstrap live
smoke без `deus.json`.

## 0. Соответствие SPEC

| Блок SPEC | Карточки | Где проверка | Статус |
|---|---|---|---|
| S1 ledger pending/complete | C1, C2 | unit C1/C2; A1 | PASS по покрытию; m2, m3 |
| S2 exactly-once reconciliation | C4, C5 | unit C4; A2/A3/A7; A4 | **PARTIAL**: M1, M2, M3 |
| S3 unknown ≠ 0, known zero, cap | C3, C4, C5, C7 | unit C3/C4/C5/C7; A1/A4/A5 | **PARTIAL**: K1, K2, M1 |
| S4 per-agent budget и preflight | C6 | unit C6; A6 | **PARTIAL**: M4 |
| S5 совместимость `team.json` | C4 | legacy/malformed tests; A7 | PASS; m1 |
| S6 live-CLI stack/stack_strict | C7, C8 | cli-board/cli-team; A8 | **PARTIAL**: M5, M6 |
| S7 live smoke и C16 | C9, C10 | grep; A9/A10 | **PARTIAL**: M7 |
| S8 сохранить 2b | C10 + регрессия C1–C9 | targeted 2b-набор; A12/A13 | PASS по плану |

Acceptance A1–A13 покрыты карточками и командами (C10 §10.5), но A4/A5 нельзя
считать закрытыми до исправления M1/K1/K2, а A10 — до M7.

Non-goals SPEC §5: conductor, миссии, UI, V1 DAG, параллельные внутренние
карточки, auto-accept/auto-merge, изменение `deus.json`/`.opencode/**`, новые
колонки `board.db`, новые CLI-команды/exit-коды, runtime kill switch — не
нарушены. Наоборот, PLAN §0.2 и §1.6 явно фиксируют их как не-цели.
Scope creep не найден.

## 1. Порядок, зависимости и Type

### 1.1. Порядок

Заявленный порядок: **C1 → C2 → C3 → C4 → C5 → C6 → C7 → C8 → C9 → C10**,
строго последовательно, без параллельного исполнения. Карта §2 не содержит
циклов; C10 зависит от C1–C9 и live-гейта A1–A7.

Формально граф корректен, но есть скрытая зависимость, отражённая в M3: C4
обещает сверку «после каждой complete (через callback C6)», а сам callback
появляется только в C6, то есть после C4/C5. Если C4 оставить в текущей
формулировке, её Definition of Done нельзя выполнить в границах C4; если
ограничить C4 только task-boundary reconciliation — нужно явно переписать DoD
и тесты. C5 при этом использует тот же `persistRun`, который существует только
внутри `runCodingTeam` (см. M3).

### 1.2. Type карточек

Все десять карточек — `Type: exploratory`, у каждой есть `Files` и проверки.
`mechanical`-карточек нет, поэтому риск «локальная модель возьмёт карточку без
известных файлов и образца» отсутствует. C9 (docs) тоже помечена
`exploratory`, хотя правит только текст; это допустимо, потому что требует
сверки с фактическим кодом C1–C8.

### 1.3. Трассировка SPEC → карточки

| SPEC | S1 | S2 | S3 | S4 | S5 | S6 | S7 | S8 |
|---|---|---|---|---|---|---|---|---|
| Карточки | C1, C2 | C4, C5 | C3, C4, C5, C7 | C6 | C4 | C7, C8 | C9, C10 | C10 + C1–C9 regression |

| Acceptance | A1 | A2 | A3 | A4 | A5 | A6 | A7 | A8 | A9 | A10 | A11 | A12 | A13 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Карточки | C1/C2/C3 | C4 | C4 | C5 | C3/C5/C7 | C6 | C4 | C8 | C9 | C10 | C10 | C10 | C10 |

Покрытие полное по составу; проблемы — в качестве проверок, не в отсутствии
трассировки.

---

## 2. Critical

### K1. Глобальный `--max-cost` не проверяется между сессиями внутри stack-карточки

**Где:** PLAN C5 (§1.4 п.1–2, C5 «Что?»), C6 «Per-agent budget» и §1.4 п.5;
код: `team.ts:2718–2733` (проверка cap только перед задачей), `card-stack.ts`
не получает `workCost`/`leadCost`/`budget`, только `maxCost` для clamp
(`card-stack.ts:80–116`).

**Проблема.** Cap проверяется в трёх местах: preflight до claim (C5), перед
каждой задачей в team-loop и после задачи. Внутри одной stack-карточки
`card-stack` выполняет до восьми платных сессий (discover, planning, review,
implementing, verifying, plan rework, plan review, closing). C6 перед каждой
сессией вызывает только `agentBudgetError(clampBudget(budgetFor(agent),
maxCost), usageOf(agentUsage, agent), ...)`. Это бюджет конкретного агента,
а не агрегат `workCost + leadCost`. Если у роли нет registry-бюджета, проверка
пропускается; если есть — она не видит трату других ролей. Поэтому карточка,
начатая при `costNow() < cap`, может выполнить ещё несколько сессий после
достижения cap.

**Почему важно.** S3 и §7.5 прямо требуют cap по агрегату «прошлый ledger +
текущий run + lead», а L5 — что новый run/retry не обходит cap. Сейчас
обходится не новым run, а внутренними сессиями одной карточки. A4/A5 могут
быть зелёными на task-boundary тестах и не поймать этот сценарий.

**Что должно измениться.**
- Передать в `CardStackOptions` не только `maxCost`, но и read-only
  `budget`/`spentNow`/`known` (или callback `assertCanSpend(role)`), созданный
  team-runner'ом.
- Перед каждой платной сессией проверять: `known` (иначе fail-closed при
  заданном cap), `workCost + leadCost >= maxCost` и per-agent budget; при
  срабатывании — `blocked`/`skipped` без открытия сессии.
- Тест: карточка с двумя ролями, после первой сессии `costNow() >= cap`,
  вторая сессия не открывается; `summary.cost` не растёт; board/worktree не
  мутируют.

### K2. «$0.5 максимум» в OQ1/§7.6/A10 не является жёстким максимумом

**Где:** SPEC OQ1 (строки 739–748), §7.6 (531–547), A10 (702);
PLAN §1.8 (261–293), C5 cap (711–713).

**Проблема.** OQ1 и §7.6 говорят «общий cap **$0.5 максимум (USD)** на весь
прогон», A10 — «общий бюджет $0.5», PLAN §1.8 — «для known-части он не
превышает $0.5». Но §7.5 определяет механизм иначе: «Новая paid-сессия не
стартует, если aggregate unknown или `knownSpent >= cap`». Это cap-остановка
post factum: сессия, начатая при $0.49, может стоить $0.30 и закончиться на
$0.79. Резервирования/оценки стоимости следующей сессии до её запуска нет;
`preflightCostCap` проверяет только наличие цены модели, а не верхнюю границу
расхода. Поэтому «максимум» не обеспечен.

**Почему важно.** Live smoke — единственный финальный гейт 2c, explicit
deferral запрещён. Если smoke превысит $0.5, evidence будет противоречить
A10/§7.6; если считать «$0.5» целью, а не максимумом, это надо честно
зафиксировать в SPEC и в критериях закрытия. Сейчас план обещает больше, чем
механизм.

**Что должно измениться.** Один из двух путей, выбор — за владельцем SPEC:
1. **Изменить контракт:** OQ1/§7.6/A10/PLAN §1.8 формулируют $0.5 как
   «потолок остановки; сессия, начатая ниже cap, может дать overshoot до
   стоимости одной сессии; smoke успешен только если фактический
   `summary.cost + неизвестные` ≤ $0.5, иначе 2c не закрыт».
2. **Сделать cap жёстким:** перед каждой сессией резервировать худшую стоимость
   сессии (по цене модели и верхней оценке токенов) или использовать
   provider-side limit; без резерва «максимум» недостижим.

Тест: сессия с ценой, пересекающей cap; ожидаемое поведение зафиксировано
явно, а не «по факту».

**Defect class: spec.** Это не ошибка реализации плана: §7.5 и OQ1
противоречат друг другу. PLAN §1.8 повторяет optimistic-формулировку OQ1.
Исправление требуется в SPEC до кода; после него — повторная проверка C5/C10.

---

## 3. Major

### M1. C5 дважды считает прошлый ledger в формуле cap

**Где:** PLAN C5 «Что?», строки 703–713; §1.4 п.1–2; C5 тест A4 (745–752).

**Проблема.** C5 сначала применяет reconciliation (C4) к `team.json` нового
run, а затем считает cap как `priorKnown + текущий workCost + lead >= cap`.
Но C4 добавляет `cost` прошлых complete-known записей в `workCost`
(PLAN C4: «новый complete known: добавить `cost` в `workCost`…»). После
импорта `priorKnown` уже входит в `workCost`; формула учитывает его второй раз.
Если же `workCost` задуман как «только текущий run», то это нигде не
определено, а `summary.cost` и team-loop используют его как общий агрегат.
Одна из двух трактовок даёт либо ложный cost-stop, либо обход cap.

**Почему важно.** A4 — центральный тест 2c. При двойном счёте карточка с
прошлым $0.3 и cap $0.5 остановится, хотя реально потрачено $0.3; при
недоучёте — пройдёт cap. Ошибка не будет видна на пустом прошлом ledger.

**Что должно измениться.** Зафиксировать один источник:
- либо cap проверяется **до** импорта: `priorKnown + currentWork + lead >= cap`,
  затем импорт;
- либо **после** импорта: `workCost + lead >= cap`, без отдельного
  `priorKnown`.
Добавить тест с прошлым known $0.4, текущим $0.05 и cap $0.5: ровно на
границе; ожидание — no session; и тест с прошлым $0.2 + текущим $0.1 —
session разрешена.

### M2. `costKnown` остаётся липким при resume после pending → complete known

**Где:** PLAN C4, `reconcileLedger`/`summary.costKnown` (606–638), особенно
строки 624–625, 634–635; SPEC §7.2 (461) и §8.3 инвариант 6 (606–607).

**Проблема.** C4 обещает: «same-run pending→complete пересчитывается, не
липнет». Это работает только в одном процессе, где `pendingUsageKeys` ещё
жив. При resume того же run `workCostKnown` инициализируется из прошлого
`summary.costKnown` (`team.ts:2525`), а `pendingUsageKeys` создаётся заново
(PLAN C4: `pendingUsageKeys = new Set<string>()`) и заполняется только
текущим чтением card. Если прошлый `team.json` был записан с
`costKnown=false` из-за pending, а к моменту resume pending уже стал complete
known, в card нет pending, но `workCostKnown` остаётся `false`; C4 не
пересчитывает его в `true`. `summary.costKnown` навсегда остаётся `false`.

**Почему важно.** Это ровно тот «липкий unknown», который SPEC §7.2 запрещает.
После падения между pending и complete (L2/L3) карточка может навсегда
показывать unknown, хотя стоимость известна; cap и `agentUsage` будут
консервативно блокировать, а evidence будет неверным.

**Что должно измениться.** При resume/импорте выводить `workCostKnown` из
наблюдаемого card ledger и `appliedUsageKeys`, а не наследовать прошлый флаг
слепо: либо пересчитывать по всем complete-записям (unknown только если есть
complete unknown или pending), либо хранить `unknownUsageKeys` и снимать
маркер при complete known. Тест: crash после pending → complete known →
`--resume` → `costKnown=true`, `summary.cost` содержит стоимость один раз.

### M3. Не определён writer-seam: `persistRun`/`workCost`/`pendingUsageKeys` недоступны из `runStackTask`

**Где:** PLAN C4 (626–640), C5 (703–716), C6 (810–812), §1.2 (130–141);
код: `Deps` (`team.ts:635–651`) не содержит `persistRun`/`reconcile`;
`persistRun` — локальная функция внутри `runCodingTeam` (`team.ts:2622`),
а `runStackTask` — отдельная функция (`team.ts:1152`).

**Проблема.** План говорит: `applyCardLedger(snapshot)` вызывает pure-helper
и `persistRun`; C5 импортирует прошлый ledger в `team.json` до `board.claim`;
C6 после complete вызывает `onUsageRecorded`, который «team применяет ключ и
обновляет `agentUsage`». Но `persistRun`, `workCost`, `workCostKnown` и
`pendingUsageKeys` живут в замыкании `runCodingTeam`, а `runStackTask`
получает только `Deps`. В плане нет нового seam'а в `Deps` и нет владельца
мутаций. Реализация по букве плана либо сделает `writeTeamRecord` из
`card-stack` (второй writer `team.json`, нарушение §8.2), либо потребует
неописанного ad-hoc callback'а.

**Почему важно.** Это не стилистическая деталь: от seam'а зависят
атомарность `summary.cost` + `agentUsage` + `appliedUsageKeys`, exactly-once
и stop-before-next-session. Если callback потеряет запись, C7 (см. M5)
навсегда исключит `result.cost` из агрегата.

**Что должно измениться.** Ввести явный объект/функцию в `Deps`, создаваемый
рядом с `persistRun`, например:
`reconcileCard(snapshot): {ok: true} | {ok: false, error}` и
`notePending(key)`/`spentNow()`; передать его в `runStackTask` и в
`cardStack.onUsageRecorded`. `card-stack` не вызывает `writeTeamRecord`
напрямую. Тест: callback после complete → ровно одна запись team.json,
delta+agentUsage+key вместе; ошибка записи → следующая сессия не стартует;
`persistRun` не вызывается из card-stack.

### M4. Q5-модели team-пути не совпадают с `--pipeline stack`: preflight, executor и ledger могут смотреть на разные модели

**Где:** PLAN C6 (790–797, 819–821), C8 (983–994); SPEC S4 (198–207),
контракт phase 2 Q5; код: `resolveStepModel` (`model.ts:94–117`),
`agentModels` (`team.ts:359–361`), `card-stack.ts:558–564`.

**Проблема.** `--pipeline stack` разрешает модель шага через
`resolveStepModel`: `step.model` → `stepModels` → `profile` → registry/agent
model → fallback. C8 для team-пути предлагает другой резолвер:
`step.model ?? agents.find(a => a.id === step.agent)?.model ?? options.model`,
без `profile`/`stepModels`/`resolveStepModel`. C6 preflight отдельно собирает
`agentModels[roleAgent] ?? options.model`. Если live-модель роли, registry и
stack-профиль расходятся, preflight может проверить одну модель, executor
запустить другую, а ledger записать третью (через `execution.model`/
`modelFor`). Q5 требует «модели ровно как `--pipeline stack`»; одного
`modelFor` для executor и ledger недостаточно, если сам `modelFor` не тот.

**Почему важно.** Preflight неизвестной цены — единственная защита от
платной сессии с неизвестной моделью. Если он проверяет не ту модель,
`--max-cost` пропустит неизвестную цену; evidence `card.json.usage` будет
врать о модели. Это также ломает сравнение с stack-путём.

**Что должно измениться.** Один источник effective model для роли:
`resolveStepModel` (с registry/profile, как в pipeline stack) либо
`agentModel(registry, roleAgent, fallback)`; этот же результат передавать в
preflight, `stackModelFor`/executor и в ledger. Тест: модель роли из registry
отличается от run-model; preflight видит именно её; при неизвестной цене с
cap — ошибка до claim; `card.json.usage[].model` совпадает с моделью
execution и preflight.

### M5. C7 исключает `result.cost` из агрегата без гарантии, что callback сработал; при отсутствии/сбое callback стоимость теряется

**Где:** PLAN C7 (895–903), C6 (810–812), C2 (453–454); код: `onUsageRecorded`
в C2 объявлен optional no-op; C6 `CardStackOptions` также `onUsageRecorded?`;
team-loop сейчас добавляет `result.cost` (`team.ts:2725–2726`).

**Проблема.** C7 говорит: «loop: для stack не добавлять `result.cost` к
`workCost` (C4 уже применил delta), но `costKnown===false` распространять».
Это верно только если reconciliation действительно применила **каждую** новую
complete-запись. C2 делает hook optional и no-op; C6 формально тоже
`onUsageRecorded?`. Если callback не передан, бросил до записи или был
потерян, `result.cost` — единственный носитель новой стоимости — молча
исключается. C6 говорит «callback бросил → остановиться до следующей сессии»,
но не покрывает отсутствие callback'а и не требует fail-closed в этом случае.

**Почему важно.** Это прямой путь к недоучёту: `team.json` покажет меньшую
стоимость, cap не увидит трату, evidence будет неполным. В отличие от
штатного crash-окна, здесь нет ни pending, ни непременённого ключа, по
которому resume мог бы восстановить дельту.

**Что должно измениться.** Для stack-пути сделать `onUsageRecorded`
обязательным (ошибка `invalid_input`/`blocked` до первой сессии, если его
нет) или разрешить fallback: добавлять `result.cost` только если
`result`-ключи не подтверждены `appliedUsageKeys`; в этом случае нужен
тест на отсутствие callback и на throw. Тест: stack-результат с `cost>0`,
callback отсутствует → прогон не закрывается/не теряет стоимость; callback
throw → следующая сессия не открывается, resume применяет дельту один раз.

### M6. C8 строит stack runtime по всей команде, а не по выбранным `--team-tasks`; `flow=session` в смешанной команде зависит от stack-ролей

**Где:** PLAN C8 (977–1000), особенно «есть ли active stack-задачи у команды
(`board.list({teamId})`, исключая `done`/`cancelled`)» и «`flow=session` не
зависит от наличия stack-ролей»; код: `runCodingTeam` active-stack guard
(`team.ts:2293–2307`) использует `listTeamTasks(board, options.teamId)` без
`taskIds`.

**Проблема.** Условие «есть active stack-задачи» берётся по всей команде.
Если в команде есть stack-карточка в `backlog`/`awaiting_spec`, но текущий
`--team-run --team-tasks <session-id>` выбирает только session-карточку,
C8 всё равно строит stack runtime: `resolveStackAgents` требует все пять
stack-ролей, `loadRegistry`/`agentPolicies` могут дать ошибку/предупреждение.
`runCodingTeam` тоже видит active stack-карточку и требует `cardStack`.
В результате session-путь в смешанной команде не является независимым от
stack-ролей, вопреки обещанию C8 и regression parity §9.

**Почему важно.** 2b уже имеет это свойство (стек выключен, любая active
stack-карточка роняет session-run); 2c должна его снять, а не закрепить.
Иначе `flow=session` регрессирует в командах, где есть невыбранная stack-
карточка, и A8/A12 могут это не поймать.

**Что должно измениться.** Считать потребность в runtime по выбранному
набору (`options.taskIds`/`selectReadyTasks`), а не по всей команде; либо
сделать active-stack guard в `runCodingTeam` selection-aware. Тест:
команда с session-карточкой и невыбранной stack-карточкой, `--team-tasks
<session-id>`, stack-роли отсутствуют → session-run проходит; выбранная
stack-карточка без ролей → понятная ошибка до claim.

### M7. Bootstrap live smoke в C10 неисполним: `deus.json` описан комментарием, но не создаётся; `git add deus.json` и `runCodingTeam` падают

**Где:** PLAN C10 §10.3, строки 1185–1194; `runCodingTeam` требует
`checks.length > 0` (`team.ts:2287–2291`).

**Проблема.** В блоке команд есть `mkdir`, `git init`, `git config`, затем
комментарий:
`# deus.json: один дешёвый check; пример:`
`# { "checks": [...] }`
и сразу `git add deus.json && git commit`. Файл `deus.json` ни одной командой
не создаётся. `git add deus.json` завершится ошибкой pathspec; даже если
оператор вручную создаст файл по комментарию, в плане нет проверки, что
`checks` непустой. Без `deus.json`/`checks` `--team-run` откажет `no_checks`
до первой карточки, а A10 не будет выполнена.

**Почему важно.** C10 — финальный гейт и единственная точка участия
пользователя; его команды должны быть runnable как есть. Сейчас шаг
«подготовить полигон» содержит скрытое ручное действие, не отражённое в DoD
и evidence; при буквальном исполнении live smoke не стартует.

**Что должно измениться.** Добавить явное создание файла, например:
`cat > deus.json <<'JSON' ... JSON` или `jq -n ... > deus.json`, затем
`git add`; обернуть блок в `set -euo pipefail`; добавить проверку
`test -s deus.json` и `node ... --team-run --help`/preflight, что checks
видны. В evidence фиксировать содержимое `deus.json` (без секретов). Тест:
bootstrap-скрипт создаёт репозиторий и `deus.json`, `--team-add` и
`--team-run` не падают `no_checks`.

---

## 4. Minor

### m1. C4 ужесточает контракт `appliedUsageKeys`: дубликаты и порядок не описаны в SPEC

**Где:** PLAN C4 (606–610); SPEC §7.2 (459–461).

**Проблема.** SPEC говорит: optional `string[]`, отсутствие = `[]`,
не массив строк — `invalid_checkpoint`. C4 добавляет «дубликаты и не-строки —
`invalid_checkpoint`» и требует детерминированную запись. Дубликаты в SPEC не
запрещены; более строгая валидация может отклонить файл, который SPEC считает
валидным. Порядок ключей также не зафиксирован.

**Что должно измениться.** Либо согласовать §7.2 с C4 (дубликаты запрещены),
либо в C4 дедуплицировать/сортировать при записи и валидировать только форму;
тест на legacy-файл с дубликатом.

### m2. C2 переиспользует `index`, вычисленный до reserve, после CAS-retry

**Где:** PLAN C2 (440–446).

**Проблема.** `index = card.usage.length` вычисляется до `reserveUsage`.
При `CardConflictError` план делает re-read/retry; новый ключ может получить
другой номер, а `execute(options, step, index)` останется со старым index.
Если index используется для артефактов/логов, возможна коллизия или неверная
привязка.

**Что должно измениться.** После reserve/retry вычислять index из
фактического `usageKey` (последний сегмент) или заново из card; тест:
конфликт при reserve → выполнение идёт с новым index, ключ и index совпадают.

### m3. C1 `completeUsage` может перезаписать `attempt`/`phase` резерва

**Где:** PLAN C1 (365–368).

**Проблема.** `reserveUsage` уже фиксирует `role`, `agent`, `model`,
`attempt`, `phase`. `completeUsage` принимает `attempt`/`phase` во входе и,
по описанию, ставит их; не сказано, что они обязаны совпадать с резервом или
сохраняются. Если вызывающий передаст другие значения, запись изменит
атрибуцию уже начатой сессии.

**Что должно измениться.** `completeUsage` меняет только `sessionId`,
`cost`/`costKnown`, `state`; `attempt`/`phase`/`role`/`agent`/`model`
остаются от резерва (или проверяются на равенство). Тест: complete с другим
phase → `invalid_input`, запись не меняется.

### m4. C5 не различает отсутствующий `card.json` и повреждённую карточку

**Где:** PLAN C5 (703–706).

**Проблема.** «Нечитаемая/чужая карточка → `blocked` до claim» — правильно для
parse error/foreign card. Но при `stack_run` задан и `card.json` отсутствует,
2b различает: пустой card-каталог → можно `initCard`/auto-rediscover (Q2),
а каталог с артефактами → `blocked` + `reset-stack` (`team.ts:1242–1265`).
C5 не фиксирует это различие; буквальная реализация может заблокировать
легитимный первый запуск с `stack_run` без карточки.

**Что должно измениться.** Явно: missing + пустой каталог → no prior ledger,
продолжить; missing + артефакты → `blocked`; parse/foreign → `blocked`.
Тест на обе ветки.

---

## 5. Defect class: spec — OQ1 против §7.5

Это отдельный дефект SPEC, не только плана.

| Источник | Формулировка | Следствие |
|---|---|---|
| OQ1 (739–748) | «Общий cap … **$0.5 максимум (USD)**, включая все сессии и retry» | Обещает жёсткий верхний предел |
| §7.6 (531–547) | «общий cap **$0.5 максимум** на весь прогон» | Повторяет обещание |
| §7.5 (509–521) | «Новая paid-сессия не стартует, если aggregate unknown или `knownSpent >= cap`» | Останавливает только после достижения cap; сессия может пересечь его |
| PLAN §1.8 (290–293) | «для known-части он не превышает $0.5» | Не доказано механизмом |

**Почему это важно.** A10 — обязательный live-гейт без deferral. Если
фактический `summary.cost` превысит $0.5, evidence будет противоречить
SPEC; если считать overshoot допустимым, SPEC должен это признать. Нельзя
одновременно обещать «максимум» и использовать stop-after-spend.

**Что должно измениться (SPEC, до кода).** Выбрать и зафиксировать одну
семантику:
- **soft cap:** $0.5 — цель/порог остановки; overshoot до стоимости одной
  сессии допустим, но smoke закрывается только при фактическом ≤ $0.5;
  A10/§7.6/OQ1 переформулировать;
- **hard cap:** ввести резерв/лимит на сессию или provider-side budget;
  §7.5 дополнить правилом «сессия не стартует, если remaining < reserve».

После решения — повторная проверка C5/C10 и повторный проход `plan-reviewer`.

---

## 6. Что проверено и что нет

**Проверено статически:**
- SPEC 2c (`Status: active — confirmed`, OQ1–OQ7) против PLAN C1–C10.
- Трассировка S1–S8/A1–A13, порядок и зависимости, `Type` всех карточек.
- Ключевые места кода HEAD `352ad5c`: `card-checkpoint.ts`, `card-stack.ts`,
  `team.ts`, `team-state.ts`, `cli.ts`, `pricing.ts`, `registry.ts`,
  `roles.ts`, `agents.ts`, `model.ts`.
- Non-goals и отсутствие scope creep.

**Не проверено:**
- Тесты не запускались; `npm test`, `npm run typecheck`, `git diff --check`
  и targeted-наборы не выполнялись. Выводы о поведении кода — по чтению, не
  по запуску.
- Live/paid smoke не запускался; цены провайдера и фактическая стоимость
  сессий не измерялись.
- Не проверялись внешние API/провайдеры, доступность моделей и реальные
  лимиты OpenCode.
- Предполагается, что номера строк и поведение кода на HEAD `352ad5c`
  соответствуют прочитанным файлам; при сдвиге HEAD цитаты нужно перепроверить.

## 7. Условия, при которых план станет готовым

1. Закрыть K1: cap агрегата проверяется перед каждой платной сессией внутри
   stack-карточки, а не только на границе задачи; тест с пересечением cap
   зелёный.
2. Закрыть K2 на уровне SPEC: выбрать soft/hard семантику $0.5, обновить
   OQ1/§7.5/§7.6/A10 и PLAN §1.8; evidence соответствует формулировке.
3. Исправить M1–M7: формула cap без двойного счёта; пересчёт `costKnown`
   при resume; явный writer-seam; единый Q5-резолвер моделей; fail-closed при
   отсутствии callback; session parity в смешанной команде; runnable
   bootstrap live smoke.
4. Разобрать m1–m4 или явно принять их как известные ограничения с тестами.
5. Повторный проход `plan-reviewer` по изменённым C1–C10; только после этого —
   код.

Текущий вердикт: **fail**. Старый отчёт
`.context/plan-review-report.md` относится к phase 1 (baseline `60c3c8f`) и к
2c не применяется; этот отчёт — для baseline `352ad5c`.
