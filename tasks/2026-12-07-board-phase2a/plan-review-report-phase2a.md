VERDICT: fail

# План-ревью: карточка-мини-стек, phase 2a

> Дата: 2026-12-07
> SPEC: [`SPEC.md`](../SPEC.md) — `Status: confirmed`, активный этап 2a
> PLAN: [`PLAN.md`](../PLAN.md) — `Status: draft — phase 2a`, 12 карточек C1–C12
> Baseline: HEAD `9e1a07c`; в дереве только `?? SPEC.md`, `?? PLAN.md`
> Метод: проходы 0, A–E3 и F выполнены последовательно в контексте субагента
> `reviewer`; делегирования субагентам не было. Код читался только для проверки
> фактов; тесты и typecheck не запускались (review-режим).
> Defect class: **plan**. Отдельно отмечена SPEC-неоднозначность §7.3 против
> §4/§6.1 (см. допущения A1); она не является причиной fail.

## Итог

План не готов к реализации: **1 [Critical], 5 [Major], 8 [Minor]**.

Главная проблема — recovery: `recoverRunningTasks` переводит все runner-owned
`running` в `blocked` **до** `runTask`, а план оставляет recovery без изменений.
Поэтому следующий прогон не доходит до C8/C6 ни после падения между
`attachStackRun` и `card.json`, ни после падения между `card.phase=awaiting_spec`
и `board.awaitSpec`. Это ломает §11.3 (2a), S5.4 и создаёт durable запрещённое
состояние `board.blocked` + `card.phase=awaiting_spec` (SPEC §6.4).

## 0. Соответствие SPEC §3.4

| Пункт DoD 2a | Карточки | Где проверка | Статус |
|---|---|---|---|
| 1. Схема v7, миграция v6→v7/v5/v4, read-only v6, defaults | C1 | C1 tests; `board.test.ts` | PASS (см. §6) |
| 2. `flow`, Board API, `set-flow` только backlog/NULL/без card | C1, C2, C4 | C1/C2/C4 tests | PASS с оговоркой m1 и A1 |
| 3. `card-checkpoint`, `card.json`, атомарность, начальный checkpoint до paid-сессии | C3, C6, C8 | C3/C6/C8 tests | **PARTIAL**: recovery R1, adoption M5 |
| 4. Discover/approval/hash, auto/human/strict, `spec-ready` | C5, C6 | C5/C6 tests | **PARTIAL**: guard M2, adoption M5 |
| 5. Planning/plan_review, 1–8, один rework, PLAN hash, review pass | C7 | C7 tests | PASS; нет теста restore→resume (m3) |
| 6. Pause/resume same-run и cross-run, hybrid recovery, reset-stack | C2, C8, C9 | C8/C9 tests | **FAIL**: R1, M1, M3 |
| 7. CLI add/set-flow/spec-ready/retry/reset-stack, `--board`, `--board-graph` | C4, C5, C10 | C4/C5/C10 tests | **PARTIAL**: m1, M2, m6 |
| 8. Проверки §11 (2a), typecheck, полный `npm test`, live не требуется | C12 | C12 commands | PASS по составу; приёмочные пробелы ниже |

Non-goals SPEC §3.3/§4 не нарушены: implementing/verifying/closing-сессий,
внутреннего gate/verifier, внешнего commit/merge/submit/accept, cost
reconciliation, `appliedUsageKeys`, per-agent budget mini-stack, live CLI
`flow=stack|stack_strict` и live smoke в плане нет.

## 1. Critical

### [Critical] R1. Recovery блокирует stack-карточку до того, как C8/C6 успевают её запарковать или пересоздать checkpoint

- **Где:** PLAN C8, строка 896 («Recovery: `recoverRunningTasks` не меняется»);
  C8 tests 915–919; §1.5 строки 135–138; §1.6 строка 157. SPEC §11.3 (2a)
  строки 808–814, S5.4 строки 288–290, §6.4 строки 410–412.
- **Факт кода:** `recoverRunningTasks` (`team.ts:1064-1134`) вызывается в
  `runCodingTeam` **до** выбора ready-задач (`team.ts:1294-1305`) и делает
  `board.block` каждой runner-owned `running`-задаче. `selectReadyTasks` берёт
  только `backlog`/просроченный `claimed` (`board-ready.ts:38-50`). Поэтому:
  - падение между `attachStackRun` и начальным `card.json`: board `running`,
    `stack_run` set, card отсутствует. Следующий `--team-run`/`--resume`
    сначала переводит карточку в `blocked`; C8 не выбирает её, начальный card
    не создаётся, auto-rediscover не происходит;
  - падение между `card.json phase=awaiting_spec` и `board.awaitSpec`: card
    `waiting/awaiting_spec`, board `running`. Следующий прогон снова сначала
    `blocked`; `Board.awaitSpec` из `blocked` не разрешён (§7.3: только
    `backlog`/`running`), идемпотентной парковки нет.
- **Почему это блокер:** §11.3 (2a) прямо требует «следующий прогон создаёт
  checkpoint для того же `stack_run` и начинает discover без второго attach» и
  «следующий прогон идемпотентно парковывает доску, сессии нет». Обе строки
  недостижимы через реальный `runCodingTeam`. Состояние `board.blocked` +
  `card.phase=awaiting_spec` — durable нарушение §6.4; «короткое окно,
  закрываемое следующим прогоном» не закрывается.
- **Чем исправить:** добавить в recovery (C8 или отдельная карточка) ветку для
  stack-карточек до `board.block`:
  - card валиден, `phase=awaiting_spec`/`status=waiting`, approval нет →
    `board.awaitSpec(taskId, recoveryActor, {reason, stackRun})` вместо
    `board.block` (lead actor проходит `assertOwnerIfLive` без claim token);
  - card отсутствует, каталог пуст/отсутствует, approval/usage нет → вернуть
    карточку в `backlog` (block+retry или отдельный recovery-переход), чтобы
    следующий прогон сделал attach-less init/discover; вечный `blocked` не
    оставлять;
  - card отсутствует, но в каталоге есть SPEC/PLAN/questions/attempt-артефакты,
    или card битый/чужой → `blocked` + `invalid_checkpoint` + reset.
  Тесты — end-to-end через `runCodingTeam` со stale lock/crash marker, а не
  только через `runTask`; отдельно оба окна: attach↔card и card↔awaitSpec.

## 2. Major

### [Major] M1. C6 не нормализует `card.status` после `retry`; `phase=blocked/failed/interrupted` — не фаза, а статус

- **Где:** PLAN C6 строки 716–720; C9 строки 972–981; C3 validate строки
  469–475; §1.2 строки 63–71.
- **Что неверно:** `CardPhase` по SPEC §6.1 — `discover, awaiting_spec,
  planning, plan_review, implementing, verifying, closing`. Ветка C6
  «`phase=blocked/failed/interrupted` → вернуть соответствующий статус без
  сессии» использует значения `CardStatus`, а не `CardPhase`. Если понять
  буквально — ветка мёртвая; если понять как статус — карточка после `retry`
  (board `backlog`, card `status=blocked`, `phase=discover/planning`) вернёт
  `blocked` без сессии, и `retry` никогда не продолжит работу. Если ветку
  проигнорировать, C6/C7 запускают платную сессию при `card.status=blocked`; при
  падении остаётся `board.running/blocked` + `card.blocked`, чего нет в матрице.
  C9 `retry` меняет только board, card не трогает.
- **Дополнительное окно:** C7 `pass` пишет `phase=implementing, status=running`,
  затем C9 отдельно пишет `status=blocked`. Падение между этими записями
  оставляет `card.status=running, phase=implementing`; C8 early-skip для
  `phase=implementing` возвращает terminal, но статус не нормализует.
- **Чем исправить:** на входе `runCardStack` для resumable-фаз
  (`discover/planning/plan_review`) нормализовать `blocked/failed/interrupted` в
  `status=running` и persist до любой сессии; диспетчеризовать строго по
  `phase`; terminal — только `cancelled`, `succeeded`, `implementing`. Убрать
  несуществующую `phase=blocked/...`. C7 pass + C9 staging писать одной
  card-операцией или добавить нормализацию в early-skip. Тесты: retry после
  blocked discover и blocked planning; crash между C7 pass и C9 staging.

### [Major] M2. `spec-ready`/`cancel` пишут `card.json` без проверки board-статуса и без сериализации с runner

- **Где:** PLAN C5 строки 617–637; C4 строки 547–553; C3 `approveSpec`
  строки 461–468; SPEC §6.4 строки 419–420.
- **Что неверно:**
  - `spec-ready` stack-карточки читает card и вызывает `approveSpec` **до**
    `Board.markSpecReady`, но не требует, чтобы board был `awaiting_spec`
    (кроме узкой no-op-ветки `backlog` + `planning` + approval). На карточке
    `cancelled`/`blocked`/`backlog` без approval команда запишет
    `approval/phase=planning/status=running`, затем `markSpecReady` упадёт. Для
    `cancelled` остаётся durable `board.cancelled` + `card.running/planning` —
    прямое нарушение §6.4. `approveSpec` не отвергает `card.status=cancelled`.
  - C4 говорит «cancel stack-карточки здесь только backlog/blocked/
    awaiting_spec, running — 2b», но `Board.cancel` разрешает `running`,
    `claimed`, `review`. CLI не проверяет статус перед вызовом; лид может
    отменить running-карточку, а runner затем перезапишет card.
  - `writeCard` — атомарный rename, но не CAS: два процесса (`spec-ready`,
    `cancel`, runner) делают read-modify-write и теряют updates.
- **Чем исправить:** в CLI `spec-ready` после read-only probe разрешать
  approval только при `task.status=awaiting_spec`; `backlog` — только точный
  no-op; всё остальное — `invalid_transition` **до** записи card. В
  `approveSpec`/`validateCard` отвергать `cancelled`. В C4 для stack-карточки
  в 2a запретить `cancel` из `running/claimed/review` (или явно реализовать
  safe-boundary в 2b). Для card-записи ввести CAS/lock или re-read+status check
  перед rename; тесты: cancelled + spec-ready, cancel + spec-ready, cancel во
  время running.

### [Major] M3. `reset-stack` из `blocked` оставляет board `blocked`; «новый run создаёт новый stack_run/каталог» не выполняется

- **Где:** PLAN C4 строки 543–546; C2 `detachStackRun` строки 362–364; C9
  строки 977–999; SPEC §8.2 строки 638–641; Q2 строки 909–917.
- **Что неверно:** `reset-stack` вызывает `Board.detachStackRun`, который только
  очищает `stack_run` и не меняет статус. После reset из `blocked` карточка
  остаётся `blocked`; `selectReadyTasks` её не берёт, поэтому следующий
  `--team-run` ничего не создаёт. C9 тест «reset-stack → новый run создаёт новый
  `stack_run`/каталог» пройдёт только если перед ним сделать `retry`, но план
  этого не требует и не печатает. Это главный Q2-путь: checkpoint потерян/битый,
  approval/usage уже есть → `blocked` → reset.
- **Дополнительно:** §1.2 матрица не содержит строку `blocked | NULL | старый
  card (evidence)`; после reset она возникает, хотя старый каталог по SPEC
  остаётся evidence. Строка `backlog | set | running, phase=implementing`
  недостижима: C9 staging пишет `status=blocked`, а не `running`.
- **Чем исправить:** `reset-stack` из `blocked` должен либо сам вернуть карточку
  в `backlog` (detach + retry в одной команде/транзакции), либо явно требовать
  и печатать `retry`; C9 тест — полная последовательность blocked → reset →
  retry → новый run. Добавить в матрицу `blocked | NULL | old card evidence` и
  `backlog | set | blocked, phase=implementing` (post-retry staging).

### [Major] M4. `validateCard` не требует approval для `implementing/verifying/closing`

- **Где:** PLAN C3 строки 469–475; SPEC §7.2 строки 505–506; C6 строка 707.
- **Что неверно:** C3 требует approval только для `planning|plan_review`.
  SPEC §7.2: approval обязателен для `planning/plan_review/implementing/
  verifying/closing`. Карточка с `phase=implementing` и без approval проходит
  `validateCard`; C6 terminal `phase=implementing` принимает её как
  `plan_accepted`, C9 ставит staging `blocked`. Повреждённый/чужой card может
  выглядеть «план принят» без approval и без hash.
- **Чем исправить:** требовать approval и `spec.hash === approval.hash` для
  всех фаз начиная с `planning`; `plan` — для `plan_review` и позже; тесты на
  каждую фазу без approval.

### [Major] M5. C6 при `phase=discover` всегда запускает architect и не принимает уже записанные SPEC/артефакты

- **Где:** PLAN C6 строки 709–715; C7 adoption строки 794–796; SPEC S2.6
  строки 252–253, §11.3 (2a) строки 819–820.
- **Что неверно:** `runCardStack` в `phase=discover` безусловно делает
  `buildArchitectPrompt → executor → artifact → parse → SPEC.md → card`.
  Падение после записи `SPEC.md`/`discover-attempt-N.md`/`questions.md`, но до
  `writeCard`, оставляет card `phase=discover`. Следующий resume снова платит
  architect и может перезаписать уже подтверждённый SPEC. C7 для PLAN такую
  adoption-ветку имеет (строки 794–796), C6 — нет; это нарушает «resume не
  повторяет завершённый discover» и цель durable/paid-work.
- **Чем исправить:** перед architect проверять card dir: если SPEC/artifact/
  questions есть и approval нет — распарсить/валидировать и принять в card без
  новой сессии; если артефакты противоречивы — `blocked`; тесты на crash после
  SPEC, после questions, после approval-write.

## 3. Minor

1. **[Minor] m1. C4 `set-flow` без read-only probe.** C4 тест строк 577–578
   требует «`set-flow` без доски → `not_found`, exit 1, `.deus` не создан», но
   `runBoardTask` (`cli.ts:1565-1590`) открывает writable board для всех
   действий кроме `await-spec`/`spec-ready`; `openBoard` создаст `.deus` и
   main team. C4 добавляет probe только для `reset-stack`. Добавить probe и для
   `set-flow` или убрать требование из теста.
2. **[Minor] m2. C8 guard позже `planTeamTasks`.** `planTeamTasks`
   (`team.ts:272-301`) валидирует все `backlog/claimed/review`, включая
   stack-карточки, до `runTask`. Stack-карточка с неизвестным `assignee`/`model`
   упадёт `invalid_input` до early-skip и уронит весь прогон, хотя C8 обещает
   `skipped` без мутаций. Фильтровать stack-карточки при отсутствии
   `cardStack` или добавить тест «session card + stack card с неизвестным
   assignee».
3. **[Minor] m3. Нет теста «SPEC восстановлен после mismatch → resume
   продолжает».** §11.2 (2a) требует и block, и restore→resume. C7 тесты
   покрывают только mismatch→blocked; C12 не перечисляет restore. Добавить
   тест: изменить SPEC → blocked; вернуть байты → retry/resume → planner
   запускается, новая paid-сессия не появляется до восстановления.
4. **[Minor] m4. C9 `costKnown` по наличию ledger fail-open в crash-окне.**
   C9 строки 966–969: `costKnown=false`, если в ledger есть сессия. Если
   платная сессия завершилась, но `appendUsage` не успел (crash), ledger пуст,
   и `runTask` вернёт `cost=0, costKnown=true`. В 2a live stack-flow выключен,
   поэтому это не live-обход cap; но правило нельзя переносить в 2c. Сделать
   `costKnown=false` при любом попытанном сеансе (включая failed/unknown) или
   явно записать, что 2c заменит это pending-записью.
5. **[Minor] m5. `stack + maxCost → skipped` не виден оператору.** C8 строки
   875–877 не мутирует board/worktree и не создаёт сессию — это корректный
   fail-closed по деньгам. Но если stack-карточка единственная, `teamExitCode`
   вернёт 0, а карточка останется `backlog`; в live-CLI stack-карточки до 2c
   недоступны, но тестовый/будущий путь должен печатать явный reason/warning и
   иметь тест на exit/итог.
6. **[Minor] m6. C10 противоречит phase-1 выводу `approve:`.** C10 строка 1041
   говорит «`approve:` только для stack-карточки», строка 1043 — «для
   `flow=session` прежний вывод, кроме phase-1 блока `awaiting spec`». Текущий
   `showBoard` (`cli.ts:1255-1268`) печатает `approve:` для любой
   `awaiting_spec`, включая session. Уточнить: session `awaiting_spec`
   сохраняет `approve:`, иначе phase-1 регрессия; тест на обе ветки.
7. **[Minor] m7. C3 `approveSpec` при существующем approval не говорит, что
   phase/status не сбрасываются.** C3 строки 461–468 сначала описывает
   `phase=planning/status=running`, затем «при существующем approval hash должен
   совпасть». Повторный вызов на карточке `implementing` с approval может
   откатить phase в planning. Зафиксировать: при совпадающем approval вернуть
   card без изменения phase/status; добавить тест.
8. **[Minor] m8. C6 вход `task` (id/flow/attempt) не содержит title/goal,
   нужных `buildArchitectPrompt`/`buildStackPlannerPrompt`.** C6 строки 697–700;
   `buildArchitectPrompt(task: string)` (`stack.ts:452`) и
   `buildStackPlannerPrompt(task: string, ...)` (`stack.ts:476`) требуют текст
   задачи. Указать, что передаётся `BoardTask` (title+goal) или готовый
   `taskText`; иначе discover/planner получат только id.

## 4. Структура 12 карточек

- `grep -c "^## C" PLAN.md` — **12**; у всех 12 есть `Type:`, `Files:`,
  `### Как проверить?`, `### Definition of Done`, `### Зависимости и
  деградация`, `### Зачем?`, `### Что?`, `### Как?`.
- **Type:** exploratory — C1, C2, C3, C5, C6, C7, C8, C9 (8); mechanical —
  C4, C10, C11, C12 (4). У всех mechanical есть известные `Files`; C4 имеет
  образец read-only probe (`spec-ready`), C10 — образец вывода, C11 — точные
  разделы, C12 — команды. Формального Major «mechanical без файлов/образца»
  нет. C4 при этом на верхней границе mechanical (5 поведений + тесты); если
  локальный исполнитель застрянет, её стоит разрезать, но это не блокер.
- **Files:** новые модули явно помечены (`card-checkpoint.ts`,
  `card-stack.ts`, их тесты); существующие тест-файлы (`board.test.ts`,
  `cli-board.test.ts`, `lead.test.ts`, `team.test.ts`, `cli-team.test.ts`,
  `board-graph.test.ts`) существуют. C3 указывает `stack.ts` только для
  использования `confirmSpecStatus`; правок там не требуется.
- **Команды проверки исполняемы:** `node --import tsx --test ...` совпадает с
  `npm test`-скриптом, `tsx` установлен (`node_modules/.bin/tsx`);
  `npm run typecheck` и `git diff --check` доступны. C12 `test -f
  .context/...` и `git status --short` — исполняемы.
- **Зависимости:** карта C1→C2→C3→C4→C5→C6→C7→C8→C9→C10→C11→C12 ациклична;
  C5 зависит от C4, C6 — от C5, C8 — от C2/C6, C9 — от C7/C8. Параллельного
  запуска нет. C4 зависит от C2/C3; C10 от C2/C3/C9 — обосновано.
- **DoD:** у всех 12 есть проверяемый DoD; C12 — evidence-карточка. C11
  обновляет README/C15 и добавляет interim C16; финальный C16 оставлен 2c.

## 5. Матрица состояний

PLAN §1.2 — подмножество SPEC §6.2, но неполное/с неверной строкой:

| Состояние | В PLAN §1.2 | Проблема |
|---|---|---|
| `backlog | set | running, phase=implementing` | есть (строка 63) | **Недостижимо:** C9 staging пишет `status=blocked`, а не `running`. |
| `backlog | set | blocked, phase=implementing` | нет | Реальное состояние после staging + `retry` (C9); C8 early-skip его видит. |
| `backlog | set | running, phase=planning/plan_review` | есть (строка 64) | После `retry` C9 сохраняет `status=blocked`, а не `running`; строка неверна для retry-пути. |
| `backlog | set | blocked, phase=planning/plan_review` | нет | Реальное состояние после blocked planning/review + retry. |
| `blocked | set | waiting, phase=awaiting_spec` | нет | Возникает после recovery между card и `board.awaitSpec`; durable нарушение §6.4 (R1). |
| `blocked | NULL | старый card (evidence)` | нет | Возникает после `reset-stack` из blocked (M3). |
| `cancelled | set | running/planning` | нет | Возможно через `spec-ready` на cancelled (M2); запрещено §6.4. |
| `running | set | blocked, phase=implementing` | нет | Crash между C7 pass и C9 staging; recovery закрывает board, card остаётся running (M1). |

Запрещённые §6.4 комбинации, которые план не закрывает:
- `board.blocked` + `card.phase=awaiting_spec` — durable после recovery (R1);
- `board.cancelled` + `card.running/planning` — `spec-ready` после cancel (M2);
- `flow=stack` + `stack_run=NULL` + card.json — после `reset-stack` остаётся
  старый card; план называет его evidence, но §7.3/Q3 буквально требует
  отсутствия card.json (A1);
- `card.status=running` при `board.review/done/cancelled` — 2a не доходит до
  review/done, но cancel-путь M2 создаёт аналог.

Матрица resume §1.5 в остальном соответствует SPEC §8.2: `NULL` → discover;
set + card нет/пусто → auto-rediscover; set + артефакты → blocked/reset;
awaiting_spec без approval → парковка; с approval → planning; planning/
plan_review → hash + продолжение; implementing → terminal 2a; cancelled →
audit. Но строки «awaiting_spec без approval» и «card нет/пусто» нереализуемы
без R1.

## 6. v7, resume, cross-run, hash

- **v7:** C1 закрывает `flow`/`stack_run`, rebuild, v6/v5/v4, идемпотентность,
  read-only v6, defaults `session/NULL`, индексы, `user_version=7`, version>7.
  Одна транзакция и backup-процедура — в C1/C11. PASS. Замечание: на fresh DB
  `SCHEMA` создаёт v7, затем `version<6` всё равно запускает v6-rebuild
  (временно удаляя flow/stack_run) и только потом v7; конечное состояние
  верное, но формулировка «новая БД создаётся сразу как v7» неточна. Не блокер.
- **Resume same-run:** C9 покрывает `--resume` и «завершённые фазы не
  повторяются»; C6/C7 диспетчеризуют по phase. Чистые пути PASS; retry-статус
  (M1) и recovery (R1) ломают crash-пути.
- **Cross-run:** C8 `stackRun = task.stackRun ?? options.runId`, attach только
  при `NULL`, каталог старого `stack_run`, второй checkpoint не создаётся.
  PASS для чистого пути; `planTeamTasks` видит stack-карточки до guard (m2).
- **Hash:** C3 `approveSpec` считает SHA-256 точных байтов после
  `confirmSpecStatus`; C7 проверяет SPEC/PLAN до planning/review и после
  review; PLAN/plan.json детерминированы. PASS для 2a. Нет теста restore→resume
  (m3). Hash guard перед implementing/merge — 2b, корректно исключён.
- **`spec-ready` идемпотентность:** C5 no-op для backlog+planning+approval и
  повтор после approval; PASS по тексту, но guard M2.
- **`card.json`:** C3 version/taskId/stackRun/flow/phase/status/questions/
  usage/atomic/unknown keys; PASS, кроме approval для implementing+ (M4).

## 7. Покрытие §11 (2a)

| Пункт | Карточка/тест | Статус |
|---|---|---|
| §11.1 v6 fixture → v7, строки/model/attempt/индексы | C1 | PASS |
| §11.1 идемпотентность, v5/v4, read-only v6, version>7 | C1 | PASS |
| §11.1 старые строки `session/NULL` | C1 | PASS |
| §11.1 `add --board-flow session/default/bogus` | C4 | PASS |
| §11.1 live-CLI stack отклонён; Board API создаёт | C4/C2 | PASS |
| §11.1 session без stack_run/card; stack disabled без мутаций | C8 | PASS с m2 |
| §11.2 auto-approval, hash, planning в том же прогоне | C6/C9 | PASS |
| §11.2 вопросы → awaiting_spec, exit 2, team.json waiting | C6/C8/C9 | PASS |
| §11.2 stack_strict всегда awaiting | C6 | PASS |
| §11.2 spec-ready stack: confirm/hash/approval/planning/backlog | C5 | PASS с M2 |
| §11.2 spec-ready ошибки: SPEC/card/stack_run, approval не теряется | C5 | PASS с M2 |
| §11.2 spec-ready session status-only | C5 | PASS |
| §11.2 SPEC изменён → block; восстановлен → resume | C7 | **PARTIAL**: restore-тест m3 |
| §11.3 начальный card до paid; crash attach↔card | C3/C8 | **FAIL**: R1 |
| §11.3 crash card.awaiting_spec ↔ board.awaitSpec | C8 | **FAIL**: R1 |
| §11.3 crash approval ↔ spec-ready, повтор идемпотентен | C5 | PASS |
| §11.3 retry/spec-ready → новый run использует старый stack_run | C8/C9 | PASS для чистого пути; M3 reset |
| §11.3 --resume same run, завершённые фазы не повторяются | C9 | PASS; M1 retry |
| §11.3 чужой card → blocked/invalid_checkpoint, без paid | C3/C8 | PASS |
| §11.4 planner 1–8, 9+ один rework, PLAN/plan.json, hash | C7 | PASS |
| §11.4 flow=session регрессия | C8/C12 | PASS |
| §11.6 --board stack/session/read-only | C10 | PASS с m6 |
| §11.6 stack_run без card → stack: missing, exit 0 | C10 | PASS |
| §11.6 help/README/--board-graph | C4/C10/C11 | PASS |
| §11.6 typecheck/test/diff/read-only/no paid | C12 | PASS по составу; не запускалось |

## 8. Scope 2b/2c

Проверено: C1–C12 не запускают implementing/verifying/closing-сессии, не
делают внутренний gate/verifier, внешний commit/merge/post-merge gate/submit/
accept, cost reconciliation, `appliedUsageKeys`, per-agent budget mini-stack,
live CLI stack-flow и live smoke. C9 staging `blocked` — осознанная граница 2a,
2b её заменит; C9 явно это фиксирует. C3 резервирует поля `currentCard`,
`cardRework`, `cardPlanRework`, `gateAttempt` под 2b, не использует их. C10
показывает phase, но не запускает implementing. C11 добавляет interim C16 2a и
прямо оставляет финальный C16 2c. Scope creep не найден.

## 9. Что не проверено

- Тесты, `npm run typecheck`, `npm test`, `git diff --check` не запускались:
  review-режим, только чтение. Команды и файлы проверены статически.
- Не проверено реальное поведение `better-sqlite3` на v7-rebuild (C1 test) и
  точные SQL-детали `migrateBoardTasksV7`; это проверяется тестом C1.
- Не прочитаны целиком существующие `team.test.ts`, `cli-team.test.ts`,
  `cli-board.test.ts`, `board-graph.test.ts`; проверено только наличие и
  пригодность имён для команд.
- Не проверен точный формат вывода `--board`/`--board-graph` после C10; C10
  тесты описывают ожидания, но не запускались.
- Не проверены live CLI/team, платные сессии и реальный recovery с stale lock;
  R1 выведен из чтения `team.ts:1064-1134,1294-1305` и `board-ready.ts`.
- Не проверены 2c-поля `team.json.appliedUsageKeys` и cost reconciliation;
  они вне 2a.
- Не проверены `C12` evidence-файл (его ещё нет), точный help C4 и README C11.
- Не проверялся `board-graph.ts` целиком; C10 опирается на существующий
  контракт и `toTask` defaults.
- `git status --short` — только `?? SPEC.md`, `?? PLAN.md`; отчёт в
  `.context/` gitignored, на дерево не влияет.

## 10. Допущения, на которых держится план

- **A1.** SPEC §7.3 буквально требует, чтобы `Board.setFlow` проверял
  отсутствие `card.json`, но §4/§6.1 запрещают `Board` читать card.json. План
  выбирает семантику «текущий checkpoint только при `stack_run != NULL`», а
  старый каталог после reset считает evidence. Это безопасно для живых
  состояний, но CLI-проверка «отсутствия card.json» в C4 не описана; если
  пользователь имел в виду буквальный §7.3, план нужно менять.
- **A2.** 2a stack-карточки создаются только через Board API/feature-флаг;
  live-CLI их не создаёт. Поэтому часть cost/recovery-рисков в 2a достижима
  только тестами; это не отменяет R1, потому что recovery-тесты обязательны.
- **A3.** `card-checkpoint` — единственный writer `card.json`, но не
  единственный процесс: CLI и runner могут писать одновременно. План не
  описывает lock/CAS; M2 требует его добавить.
- **A4.** `recoverRunningTasks` можно менять в C8 (файл `team.ts` уже в Files),
  хотя текст C8 говорит «не меняется». Без этого R1 не закрыть.
- **A5.** `runCodingTeam` — реальный путь приёмки; тесты, которые вызывают
  только `runTask`, не доказывают §11.3.
- **A6.** C4/C5 CLI-команды не берут project lock; конкурентные `spec-ready`/
  `cancel` возможны. Если продукт считает их взаимоисключающими по UI, это
  нужно записать явно.

## 11. Что исправить до кода (кратко)

1. **R1:** recovery stack-карточек: park `awaiting_spec` вместо block; missing
   card/empty dir → backlog для init/discover; артефакты/битый card → blocked.
2. **M1:** нормализация `card.status` после retry и в staging; убрать
   `phase=blocked/failed/interrupted`.
3. **M2:** `spec-ready` только из `awaiting_spec` (или точный backlog no-op);
   `cancel` stack-карточки в running/claimed/review запретить в 2a; CAS/lock
   для card-записей.
4. **M3:** `reset-stack` из blocked → retry/backlog или явная последовательность
   reset→retry; матрица `blocked | NULL | old card`.
5. **M4:** approval обязателен для implementing/verifying/closing.
6. **M5:** C6 adoption уже записанных SPEC/artifact/questions до architect.
7. **Minors:** set-flow probe, C8 preflight stack-карточек, restore→resume тест,
   costKnown crash, maxCost skip warning, C10 approve для session, C3
   approveSpec existing approval, C6 task text.

---

## Re-review (2026-12-07)

> Повторное ревью после Rework 1. `SPEC.md` не менялся. Проверены §1.2–§1.6,
> C2–C10, C12 и `## Rework 1`; код — только `team.ts`/`board.ts`/`store.ts` в
> точках, от которых зависит closure. Тесты/typecheck не запускались.
>
> **Re-review verdict: fail.** R1 закрыт не полностью: остаётся `[Major] R2`.
> Новых `[Critical]` нет. Все остальные Critical/Major и m1–m8 закрыты по
> тексту плана; новые Minors — n1–n3.

### Closure table

| Finding | Статус | Evidence / остаток |
|---|---|---|
| **R1** recovery блокирует stack до C8/C6 | **still open** | Основная ветка добавлена: §1.4 шаг 0, §1.5 recovery-абзац, C8 строки 1013–1027, e2e 1084–1090; `awaitSpec` от lead, артефакты/битый → blocked, missing-card → block+retry. Остаток — R2: `block+retry` это две транзакции `Board`; падение между ними оставляет durable `blocked`, а recovery сканирует только `running`. I13 «вечного blocked нет» не выполняется. E2e-тест не убивает процесс между block и retry. |
| **M1** phase/status, retry, staging | **closed** | C3 533–541 (явные enum, approval/plan), C6 808–821 (диспетчеризация по phase, нормализация после retry, terminal implementing→blocked), C7 933–942 (pass одной записью `implementing/blocked`), C8 1034–1035, C9 1134–1139/1182–1186; тесты C6/C7/C9. |
| **M2** `spec-ready`/`cancel` guard/CAS | **closed** | C5 702–729/748–752 (board-статус до card-записи, CAS, cancelled→error), C4 616–631/660–665 (cancel guard + CAS), C3 522–527 (`approveSpec` отвергает cancelled, no-op при approval), §1.3 I14. Кросс-сторовая гонка сужена CAS и запретом cancel из running/claimed/review; в 2a активного runner на этих статусах нет. |
| **M3** reset-stack оставляет blocked | **closed** | C2 410–417 (`Board.resetStack` одной транзакцией → `backlog`+`stack_run=NULL`, без attempt+1), C4 620–623, C9 1157–1159/1190–1192, §1.2 60–61. Последовательность blocked → reset → backlog → новый run → новый `stack_run` есть. Остался только stale row n1. |
| **M4** approval для implementing+ | **closed** | C3 533–541: approval для `planning/plan_review/implementing/verifying/closing`, plan с `plan_review`; тесты 563–565. C6 terminal проверяет approval+plan. |
| **M5** discover adoption | **closed** | C6 822–836/863–867: adoption `discover-attempt-*.md`/SPEC/questions без сессии, approved SPEC не перезаписывается, противоречия → `blocked`; тесты crash после artifact/SPEC/questions. |
| **m1** set-flow без probe | **closed** | C4 616–619/652–659: read-only probe до writable, проверка card для текущего `stack_run`, тест «`.deus` не создан». |
| **m2** `planTeamTasks` валит stack | **closed** | C8 1028–1039: guard до `taskSettings`, `planTeamTasks` пропускает stack в 2a; тест session+stack с неизвестным assignee. |
| **m3** нет restore→resume | **closed** | C7 970–971: mismatch → blocked, возврат байтов → planner; C12 1378–1379. |
| **m4** `costKnown` fail-open | **closed** | C9 1143–1147/1193–1195: `costKnown=false` для любого card-stack, тест пустого ledger; I10. |
| **m5** `maxCost+stack` тихий exit 0 | **closed** | C8 1032–1033/1076–1077: `error cost_not_ready`, team exit 1; C12 1382. Осталась только неоднозначность приоритета n2. |
| **m6** C10 `approve:` | **closed** | C10 1238–1246/1258–1262: `approve:` у любой `awaiting_spec`, session сохраняет phase-1 блок, stack добавляет flow/stack/spec; тесты обеих веток. |
| **m7** `approveSpec` сбрасывает phase | **closed** | C3 525–527/566–570: при существующем approval — hash check и no-op без записи phase/status; тест на implementing. |
| **m8** C6 без title/goal | **closed** | C6 797–801/852–853: `taskText = title+goal`, пустой title/goal → invalid_input до сессии; тест prompt. |

### Новые находки

#### [Major] R2. Recovery missing-card делает `block` и `retry` двумя транзакциями — окно durable `blocked` остаётся

- **Где:** PLAN §1.4 шаг 0 (строки 121–127), §1.5 recovery-абзац (183–189),
  C8 строки 1020–1022 и e2e 1084–1087; §1.3 I13 (строка 116).
- **Что неверно:** missing-card/пустой каталог recovery описан как
  `board.block` + `board.retry` → `backlog`. `Board.block` и `Board.retry` —
  два независимых `write`-транзакции (`board.ts:762-826`). Падение процесса
  между ними оставляет карточку в `blocked` с сохранённым `stack_run` и без
  card. Следующий `recoverRunningTasks` сканирует только `running`
  (`team.ts:1076`), поэтому такую карточку не подхватит; `selectReadyTasks`
  тоже не берёт `blocked`. Нужен ручной `retry`, то есть I13 «вечного `blocked`
  нет» и R1-критерий «следующий прогон создаёт checkpoint» не выполняются в
  этом окне. E2e-тест C8 убивает процесс до recovery, а не между block и retry.
- **Чем исправить:** сделать recovery одним переходом `Board.recoverStack`
  (`running` → `backlog`, `stack_run` сохраняется, `attempt+1`/очистка
  execution/lease — как retry) в одной транзакции; либо обернуть block+retry в
  один `Board.write`; либо научить recovery сканировать `blocked` stack-карточки
  с missing-card и возвращать их в backlog. Добавить тест: kill между block и
  retry → следующий `runCodingTeam` создаёт card/discover, вечного blocked нет.

#### [Minor] n1. Строка матрицы `blocked | NULL | old card` ссылается на reset-stack, который теперь даёт backlog

- **Где:** §1.2 строка 60–61: «`reset-stack` уже очистил указатель; нужен
  `retry`»; против C2 410–417, C4 620–623, C9 1157–1159/1190–1192, где
  `Board.resetStack` из `blocked` сразу даёт `backlog`.
- **Что неверно:** `blocked | NULL | old card` — состояние после
  `detachStackRun`, а не после `reset-stack`; текущая формулировка противоречит
  C9. Это не ломает acceptance (C2/C4/C9 однозначны), но матрица вводит в
  заблуждение.
- **Чем исправить:** заменить «reset-stack» на `detachStackRun` или убрать
  строку, если detach в 2a не используется.

#### [Minor] n2. Приоритет `maxCost` и выключенного runtime в C8 не задан

- **Где:** C8 1028–1033: сначала «stack без `cardStack` → `skipped`», затем
  «stack + `maxCost` → `error cost_not_ready`»; I9 (строка 109) требует
  видимую ошибку при `maxCost`.
- **Что неверно:** если одновременно нет runtime и задан `maxCost`, порядок
  проверок решает, будет `skipped`/exit 0 или `error`/exit 1. Live-CLI 2a
  stack-карточки не создаёт, но Board API/тесты могут; fail-closed обещан
  безусловно.
- **Чем исправить:** явно поставить `maxCost` guard перед runtime-skip (или
  наоборот, если это осознанное решение) и добавить тест «stack + maxCost без
  cardStack».

#### [Minor] n3. Fresh DB в C1 всё ещё проходит v6-rebuild до проверки v7-колонок

- **Где:** C1 329–333: `migrate` = `ensureBoardTaskColumns` → `if (version < 6)
  migrateBoardTasksV6` → `if (version < 7) migrateBoardTasksV7`; при этом
  fresh DB `SCHEMA` уже создала v7, а тест 356–357 требует «без лишнего
  rebuild».
- **Что неверно:** для `user_version=0` v6-rebuild всё равно выполнится,
  создаст v6-таблицу без `flow`/`stack_run`, удалит v7-таблицу; после этого
  v7-rebuild уже не может быть пропущен по `PRAGMA table_info(flow)`. Тест
  «fresh DB без лишнего rebuild» с текущей формулировкой не сходится.
- **Чем исправить:** пропускать v6-rebuild при `version === 0`/наличии v7-колонок
  (`if (version > 0 && version < 6)`) или явно описать, что fresh DB делает
  v6→v7; тест привести к фактическому порядку.

### Дополнительные проверки

- **C7/C8/C9/C10 против §1.2:** C7 pass пишет `implementing/blocked` одной
  записью, C8 `plan_accepted` делает только `board.block`, C9 не переписывает
  card; это согласовано с §1.2 `blocked | set | blocked/implementing` и
  `backlog | set | blocked/implementing` после retry. C10 `approve:` для
  session сохранён. Противоречие только n1 (stale `blocked | NULL | old card`).
  Строка `backlog | set | running/planning` выглядит недостижимой (после
  `start` board уже `running`), но не запрещённой; это не блокер.
- **costKnown/maxCost:** C9 1143–1147 даёт `costKnown=false` для любого
  card-stack, включая пустой ledger; C8 1032–1033 даёт `error cost_not_ready`
  и team exit 1. Fail-closed по деньгам закрыт; остаётся n2 (приоритет при
  выключенном runtime).
- **C10 phase-1:** C10 1238–1246 сохраняет `approve:` у session
  `awaiting_spec`; тест 1260–1262. Регрессии нет.
- **Scope 2b/2c:** C7 pass — `implementing/blocked` staging без сессии; C9 —
  только `board.block`; C8 — без merge; C11 — interim C16, финальный C16 2c;
  C12 — без live smoke. Нового scope 2b/2c нет.
- **Структура:** `grep -c "^## C" PLAN.md` — 12; `## Rework 1` на месте; у всех
  12 есть `Type`, `Files`, `Как проверить?`, `Definition of Done`,
  `Зависимости и деградация`; команды `node --import tsx --test ...`,
  `npm run typecheck`, `git diff --check` исполняемы.

### Что не проверено

- Тесты/typecheck/`npm test` не запускались; closure проверен по тексту PLAN и
  чтению `team.ts`/`board.ts`/`store.ts` в точках recovery, block/retry,
  resetStack, CAS и preflight.
- Не проверен реальный v7-rebuild в SQLite (C1 test) и точный fresh-DB порядок.
- Не проверены live CLI/team, stale-lock recovery и конкурентные `spec-ready`/
  `cancel` на реальных процессах.
- Не проверен точный формат `discover-attempt-*.md` для adoption (C6) и
  `--board`-вывод C10; тесты описаны, но не запускались.
- 2c cost reconciliation/`appliedUsageKeys` вне 2a.

### Re-review verdict

**fail** — R1 закрыт частично, остаётся `[Major] R2` (атомарность
`block+retry` в recovery). Все остальные Critical/Major закрыты; новых
Critical нет. Для pass нужно: один атомарный recovery-переход
`running` → `backlog` с сохранением `stack_run` (или эквивалент) + e2e-тест
падения между block и retry; затем n1–n3.

---

## Narrow re-review (2026-12-07)

> Узкое ревью Rework 1b: только R2 и n1–n3, плюс проверка, не внесла ли
> правка новых Critical/Major. `SPEC.md` не менялся; тесты/typecheck не
> запускались. Исторический первый verdict `fail` выше относится к первому
> проходу; итоговый verdict этого прохода — **pass**.

### R2 / n1–n3

| Пункт | Статус | Evidence / остаток |
|---|---|---|
| **R2** missing-card recovery: `block`+`retry` двумя транзакциями | **closed** | C2 428–439: `Board.recoverStack` одной транзакцией `running|blocked → backlog`, `stack_run`/`attempt` сохранены, claim/lease/execution/blocked_reason/verification/result/artifacts очищены, событие `task/stack-recovered`, повтор на `backlog` — no-op без второго события. C8 1041–1060: recovery до `selectReadyTasks`, missing-card/пустой каталог → `recoverStack`; sweep видит `blocked+stack_run+no card`; валидный blocked-card не трогается; артефакты/битый card → blocked. C8 1127–1139: тесты (а) running+missing-card, (б) blocked+missing-card, (в) идемпотентный no-op, (г) тот же `stack_run`/каталог, без второго `stack_run`. I13 113. `block+retry` в missing-card пути больше нет (упоминание в C8 1046 — комментарий о старом окне). |
| **n1** матрица `blocked|NULL|old card` | **closed** | §1.2 75: строка теперь явно про `detachStackRun` (не reset-stack); reset-stack документирован как `backlog+NULL` в §1.5/§1.6, C2 420–427, C4 620–623, C9 1210–1212. `detachStackRun` (C2 417–419) корректен: только backlog/blocked, очищает `stack_run`, старый каталог не трогает. Остаток: строка физически осталась (для detach), но больше не противоречит reset-stack; если требовалось удалить её полностью, это косметическая чистка, не блокер. |
| **n2** приоритет runtime/`maxCost` | **closed** | C8 1061–1070: строгий порядок `flow=session` → старый путь; `flow != session` без runtime → `error invalid_input`; runtime + `maxCost` → `error cost_not_ready`; `skipped` только для `phase=implementing`/гонок. Тест 1117–1119: stack без runtime + maxCost → `invalid_input` (flow-gate первым); stack с runtime + maxCost → `cost_not_ready`, exit 1; мутаций нет. |
| **n3** fresh DB и v6-rebuild | **closed** | C1 333–338/352–367: `PRAGMA table_info(board_tasks)` читается до версионных веток; если `flow` уже есть, v6- и v7-rebuild пропускаются; `if (version > 0 && version < 6)` для v6; `if (version < 7)` для v7. Fresh DB (`version=0`, `SCHEMA` v7) → rebuild-count=0, `user_version=7`; v5/v4 → v6→v7; тест на порядок и rebuild-count есть. |

### Новые находки

- **`[Minor] n4`.** Recovery-sweep C8 1041–1060 описан до guard-ов runtime
  (1061–1070) и не говорит, что stack-recovery выполняется только при
  наличии `cardStack`. Если runtime выключен, а на доске есть `blocked`
  stack-карточка с `stack_run` и без card, sweep может сделать
  `recoverStack` → `backlog` до того, как `runTask` вернёт `invalid_input`.
  Это узкий edge (live-CLI 2a stack-карточки не создаёт), но он расходится с
  I9/C8 DoD «выключенный flow не мутирует состояние». Исправить: gate
  stack-recovery на `options.cardStack`/runtime или добавить тест
  `blocked+missing-card` без runtime.
- **`[Minor] n5`.** C8 R2-тест (г) 1137–1139 говорит «следующий run
  продолжает тот же checkpoint (`card.json`/каталог), не повторяет
  завершённый discover». Для missing-card recovery checkpoint отсутствует:
  следующий run создаёт начальный card в том же каталоге и выполняет
  discover (он не был завершён). Тест нужно переформулировать как «тот же
  `stack_run`/каталог, без второго `stack_run`, новый начальный card и один
  discover»; продолжение существующего checkpoint — отдельный путь после
  `retry` валидного blocked-card. Это дефект формулировки теста, не кода.

Новых `[Critical]`/`[Major]` правка не внесла.

### Проверки

- **R2:** `recoverStack` — одна транзакция `write` + `recordEvent`; no-op на
  `backlog` с тем же `stack_run`; сохраняет `stack_run`/`attempt`; C8
  missing-card не делает `block`+`retry`. Sweep `blocked+stack_run+no card`
  идемпотентен; валидный blocked-card (человеческий retry) не трогается;
  артефакты/битый card → blocked. I13 доказуем одним переходом.
- **C8 приоритет:** flow/runtime → `maxCost` → stack; `skipped` не для
  stack+maxCost; тест приоритета есть.
- **C1:** PRAGMA до version-веток; fresh DB не проходит v6; rebuild-count=0.
- **n1:** reset-stack → `backlog+NULL`; detachStackRun корректен; строка
  матрицы осталась только для detach.
- **Матрица/C7/C8/C9/C10:** новых противоречий, кроме n1-остатка и n5-теста,
  не найдено; закрытые M1–M5/m1–m8 не переоткрывались.
- **Scope:** 2b/2c не появились; C7 pass — `implementing/blocked`, C9 — только
  `board.block`, C8 — без merge, C11 — interim C16, C12 — без live smoke.
- **Структура:** 12 карточек, `## Rework 1b` на месте; у всех 12 есть Type/
  Files/проверка/DoD/зависимости; команды исполняемы.

### Что не проверено

- Тесты/typecheck/`npm test` не запускались; проверка по тексту PLAN и чтению
  `team.ts`/`board.ts`/`store.ts` в точках recovery, block/retry, resetStack,
  CAS, preflight.
- Не проверен реальный v7-rebuild/fresh-DB порядок в SQLite; C1 test.
- Не проверены live CLI/team, stale-lock recovery и конкурентные
  `spec-ready`/`cancel`.
- Не проверены точный формат `discover-attempt-*.md` и `--board`-вывод C10;
  тесты описаны, но не запускались.
- 2c cost reconciliation/`appliedUsageKeys` вне 2a.

### Narrow re-review verdict

**pass** — R2 закрыт атомарным `Board.recoverStack`; n1–n3 закрыты; новых
Critical/Major нет. Новые Minors n4/n5 не блокируют, но их стоит закрыть до
кода (gate stack-recovery по runtime; переформулировать R2-тест (г)).
