# Доска задач

Долгоживущая команда ведёт задачи в `<project>/.deus/board.db` (SQLite, WAL).
`--board` открывает базу **только на чтение**: ничего не создаёт и не меняет.

Статусы: `backlog → claimed → running → review → done`, плюс `blocked`, `cancelled`
и `awaiting_spec` — человеческая пауза: карточка ждёт спецификацию, а не исполнителя,
и `--team-run` её не берёт.
У задачи есть `flow`: `session` (по умолчанию, прежний путь team) или
`stack`/`stack_strict` (mini-stack, phase 2b–2c). `flow=session` не получает
`stack_run` и `card.json`.
`running → done` запрещён: результат обязан пройти `review`, а в `done` задачу переводит
только пройденный gate (`verification.status = passed`). Доска сама проверки не запускает:
вызывающий передаёт результат `gate.ts` в `submit`, и только он отвечает за его правдивость.

Переходы phase 1:

| Из | Действие | В |
|---|---|---|
| `backlog` | `await-spec` | `awaiting_spec` |
| `awaiting_spec` | `spec-ready` | `backlog` |
| `awaiting_spec` | `cancel` | `cancelled` |

`await-spec` из любого другого статуса, как и `spec-ready` не из `awaiting_spec`, —
`invalid_transition` (exit 1). Исключение — stack-карточка в `backlog`: `spec-ready` для неё
штатный идемпотентный no-op (ничего не пишет), закрывающий окно падения после approval.
Обе команды бесплатные: не зовут модель, не создают
сессию, не меняют `attempt` — повторная команда не даёт тихого no-op, а ту же ошибку.

`awaiting_spec` на доске — не фаза пайплайна: в stack (`run.json`) фаза
`awaiting_spec` снимается `--approve-spec --resume`, а на доске статус снимает
`--board-task spec-ready` (и возвращает задачу в `backlog`).

Схема: `board.db` — SQLite v7. v6 добавил в `CHECK(board_tasks.status)` только
`awaiting_spec`. v7 — отдельный rebuild `board_tasks`: колонки
`flow TEXT NOT NULL DEFAULT 'session' CHECK(flow IN ('session','stack','stack_strict'))`
и `stack_run TEXT NULL` (run id `run-…`, не JSON; не уникален — несколько карточек
могут ссылаться на один run), плюс partial index по `stack_run`. Все существующие
строки получают `flow='session'`, `stack_run=NULL`. Новых `spec_hash`/`phase` на
доске нет: фаза и hash живут в `card.json`.

Миграция идемпотентна через `user_version`, forward-only; v4/v5 идут через v6, а
v6 read-only (`--board`, `--board-graph`) работает без миграции. Повторное открытие
v7 ничего не перестраивает; version > 7 — ошибка, не тихое понижение. Rebuild
таблицы не read-only: перед первой миграцией рабочей БД сделайте backup —
`cp board.db board.db.bak`.

Задачу забирает один: аренда идёт через CAS, `claimed` живёт по лизингу от 1 до 600 с
(по умолчанию 120), просроченную аренду можно перехватить. У `running` лизинга нет: если
исполнитель умер и токен потерян, задачу возвращает ведущий команды (`block`, затем
`retry`) — без токена это разрешено только ему. Зависимости (`depends_on`) не дают взять
задачу раньше предков. Каждый переход пишет событие в той же транзакции, а write-транзакции
берут блокировку сразу (`BEGIN IMMEDIATE`), иначе несколько процессов ловят
`SQLITE_BUSY_SNAPSHOT`.

Уборка не автоматическая: `prune()` (по умолчанию `done`/`cancelled` — 30 дней, события —
90) вызывается явно. Задачи, от которых зависят живые, не удаляются; события живых задач
сохраняются, чистится только висячее.

Имя команды уникально среди **активных**. После `closeTeam` имя освобождается, и при
следующем открытии создаётся новый активный `main`.

## Доска из CLI

Читать — `--board`. Менять — `--board-task <действие>` с `--board-id`; актор по умолчанию
`main` (`--board-actor`), а `assignee` и модель при создании задаются отдельно
(`--board-assignee`, `--board-model`). `--board` печатает `@assignee` и `model=…`, когда
они заданы. Вывод машинно-читаемый: `add` печатает `task: <id>`, остальные действия — `task: <id> status: <…>`,
`claim` — `claim_token:` и `lease_until:`. Проигранная гонка за задачу — не ошибка:
строка начинается с `claim: none`, exit 0.

```bash
deus --team-add --team-name research --team-goal "…"
deus --board-task add --board-title "…" --board-goal "…" [--board-team main] \
  [--board-assignee fixer] [--board-model provider/model#variant] \
  [--board-flow session]
deus --board-task set-flow --board-id bt-… --board-flow session
deus --board-task claim --board-id bt-…
deus --board-task start --board-id bt-… --board-token … --board-execution-ref run-…/step
deus --board-task submit --board-id bt-… --board-token … --board-gate passed --board-summary "…"
deus --board-task accept --board-id bt-…
deus --board-task rework --board-id bt-… --board-note "что поправить"
deus --board-task retry --board-id bt-…
deus --board-task block --board-id bt-… --board-reason "…" [--board-token …]
deus --board-task cancel --board-id bt-… [--board-token …]
deus --board-task await-spec --board-id bt-… [--board-reason "…"]
deus --board-task spec-ready --board-id bt-…
deus --board-task reset-stack --board-id bt-…
deus --board-from-plan <plan.json> --team-name <name>
```

`--board-from-plan` — adapter C1 (режим описан в [fanout.md](fanout.md)): при
`fanout.implement.mode="C1"` он превращает `plan.json` в набор `flow=session`
задач указанной активной команды. Mapping пишется в
`.deus/fanout/<teamId>/<planHash>.json` последним, задачи несут маркер
`[fanout-c1 …]` и pinned `planHash` (SHA-256 точных байтов плана). Adapter
отказывает при живом наборе (`stale-live`: живые задачи другого набора надо
сначала отменить) и при terminal-наборе с `done` (`stale-terminal`): из `done`
отменить нельзя, hash запирается навсегда; новый hash без правки плана/SPEC
невозможен — remedy описан в [fanout.md](fanout.md) (новая команда
`--team-add`). Команда требует `--team-name`, берёт project lock (`run_busy`
при живом владельце), команду не создаёт и сессий не запускает.
`--team-run` отказывает `partial_set` на partial-наборе (см. ниже и
[team.md](team.md)).

`--board-flow` допустим только с `add`/`set-flow` и принимает `session|stack|stack_strict`;
live-CLI включает все три flow. `set-flow` меняет
flow только у `backlog`-задачи с `stack_run=NULL`; `card.json` проверяется лишь для
текущего `stack_run`, поэтому после `reset-stack` старый evidence-card не мешает, а без
текущей карточки команда проходит; иначе — `invalid_transition`. `add` без флага создаёт `flow=session`.

`submit` требует явный `--board-gate`: доска не угадывает, прошли проверки или нет.
Ошибка печатается как `error: <код>: <текст>` и даёт exit 1. Код есть у переходов доски
(`invalid_transition`, `not_owner`, `verification_required`, `not_found`…) и у ошибок
аргументов (`invalid_input`), так что агент-ведущий разбирает код, а не строку.

`await-spec`/`spec-ready` — переходы без токена: доска сначала проверяется
read-only, поэтому без доски или задачи — `not_found` (exit 1), а `.deus` и команда
`main` не создаются; вывод — `task: <id> status: <…>`. Для обычной карточки
`spec-ready` остаётся phase-1 status-only переходом `awaiting_spec → backlog`
(без файлов, hash, модели и расхода). Для stack-карточки (`stack_run` задан) он
дополнительно проверяет `card.json`, подтверждает `Status:` в SPEC, считает
SHA-256, пишет approval и `phase=planning`; модели, сессии и расхода по-прежнему
нет. `reset-stack` разрешён из `backlog`/`blocked`, очищает `stack_run` (blocked
заодно возвращает в `backlog`) и печатает путь старого каталога как evidence.

`--board-message <text>` кладёт заметку человека на задачу (`task/human-message`):
нужны `--board-id`, актор — `--board-actor` (по умолчанию `main`); вывод —
`task <id>: note added`. Заметка не меняет статус задачи; раннер читает её только в
промпт rework (последние три, обрезанные в 500 символов).

`--board` печатает по командам: `team <name> (<teamId>) — <status>`, затем задачи;
`awaiting_spec`-задачи — отдельным блоком до остальных, с готовой командой:

```text
  awaiting spec:
    bt-… Название (attempt 1) @assignee flow=stack stack=awaiting_spec stack_run=run-…
      spec: .deus/runs/run-…/bt-…/SPEC.md
    approve: deus --board-task spec-ready --board-id bt-…
```

У stack-карточки в обычной строке добавляется `flow=stack|stack_strict`,
`stack=<phase>` и `stack_run=run-…`; `flow=session` печатается как раньше. Если
`stack_run` задан, а `card.json` нет, выводится `stack: missing` и warning в stderr,
exit 0; битый card — `stack: invalid`, тоже warning и exit 0. `approve:` печатается
один раз и сохраняется у `awaiting_spec`. Заметки печатаются после строки задачи
(`note [actor, дата]: текст`). Если в команде только `awaiting_spec`-задачи,
печатается только блок `awaiting spec`; `(no tasks)` — только когда задач нет вообще.

## Stack-карточки: `flow`, `card.json` и resume (phase 2c)

Stack-карточка — обычная задача доски с `flow=stack|stack_strict`; `--team-run`
делает claim, worktree и `start`, а дальше фазы mini-stack ведёт `card-stack`.
Phase 2c проходит путь `discover → planning → plan_review → implementing →
verifying → closing` и отдаёт закрытую карточку внешнему пути team:
`commitWorktree` → `mergeBranch` → post-merge gate → `submit` → `accept`.
Staging-останова больше нет; live-CLI `flow=stack|stack_strict` включён, а
стоимость сходится через pending/complete ledger, `appliedUsageKeys`,
per-agent budget и агрегатный cap (см. [Модель и стоимость](operations.md#модель-и-стоимость)).

Checkpoint лежит в `.deus/runs/<stackRun>/<taskId>/`:
`card.json`, `SPEC.md`, `PLAN.md`, `plan.json`, discover/plan/plan-review артефакты.
`card.json` содержит `version`, `taskId`, `stackRun`, `flow`, `phase`, `status`,
`attempt`, `worktree`, ссылки и hash SPEC/approval/PLAN, `questions`, счётчики
rework и append-only `usage`. `phase` — только незавершённые фазы (`discover`,
`awaiting_spec`, `planning`, `plan_review`, `implementing`, `verifying`, `closing`);
`status` — состояние исполнения (`running`, `waiting`, `blocked`, `failed`,
`interrupted`, `succeeded`, `cancelled`). `waiting` возможен только вместе с
`awaiting_spec`, `succeeded` — только в `closing`.

Правила checkpoint:

- Писатель ровно один — `card-checkpoint`. `Board` остаётся единственным писателем
  статусов доски и `card.json` не читает; team только переводит результат фазы в
  переход доски. `card.json` не попадает в worktree.
- Read-modify-write идёт под per-card межпроцессным lock `card.lock` рядом с
  `card.json`: живой owner ждётся, мёртвый перехватывается по pid, чужой или
  нечитаемый owner — отказ. Lock не реентрантный и держится только на короткую
  запись, не на сессию, gate или git.
- Запись атомарна (`card.json.tmp` → rename) и идёт через CAS: ожидаемый SHA-256
  точных прочитанных байтов. Несовпадение — конфликт, а не перезапись; битый
  `card.json` — `invalid_checkpoint`, не «пустой». Lock и CAS дополняют друг
  друга: hash сверяется уже под lock.
- `taskId`/`stackRun`/`version` валидируются до сессии; `card.flow` обязан совпадать
  с flow карточки, иначе run останавливается `blocked`.

Порядок старта до первой платной сессии: проверить flow; claim (CAS), worktree,
`start`; `stackRun = task.stackRun ?? runId`; при `stack_run=NULL` —
`attachStackRun` (только `running` и только stack-flow; другое непустое значение —
`invalid_transition`); затем прочитать или атомарно создать начальный `card.json`
(`phase=discover`, `status=running`, `attempt`, `worktree`) и только после этого
запускать `architect`. Cross-run resume использует `task.stackRun`, а не новый
`runId`: новый run получает новый worktree/branch/`team.json`, но тот же
`stack_run` и каталог карточки, без второго attach и второго `card.json`.

**Recovery** выполняется на каждом заблокированном прогоне до выбора задач:

- `running` с валидным card: `phase=awaiting_spec` без approval паркуется через
  `Board.awaitSpec` без сессии; любая другая незавершённая фаза, включая
  `implementing`/`verifying`/`closing`, закрывается `blocked` с подсказкой про
  `retry` — вслепую paid-сессия не повторяется.
- `card.json` нет, а каталог пуст/отсутствует — `recoverStack` возвращает задачу в
  `backlog`, сохраняя `stack_run` и `attempt`; следующий прогон создаёт checkpoint
  заново и начинает discover.
- `card.json` нет, но в каталоге есть артефакты, либо card битый/чужой — `blocked`
  (`invalid_checkpoint`). Валидный `blocked` card — человеческая точка `retry`, его
  recovery не трогает.
- `reset-stack` — одна команда для потерянного/битого checkpoint: только из
  `backlog`/`blocked`, очищает `stack_run`, `blocked` возвращает в `backlog`, старый
  каталог остаётся evidence; следующий запуск создаёт новый `stack_run`.
  `retry` и `cancel` `stack_run` сохраняют.

**Hash guard.** Перед входом в `planning` сверяется SHA-256 точных байтов `SPEC.md`,
перед `plan_review` — `SPEC.md` и `PLAN.md` — с `spec.hash`/`approval.hash`/`plan.hash`
из card.
Approval меняет только строку `Status:` и хэширует уже утверждённые байты; mismatch
даёт `blocked` с требованием восстановить файлы или сделать `reset-stack`, новая
сессия не стартует. В 2b те же проверки стоят перед каждой
implementer/verifier/closing-сессией и перед внешними `commitWorktree`/`mergeBranch`.

**Implementing, verifying, closing.** `plan_review` с `pass` одной записью ставит
`phase=implementing, status=running` и продолжает тем же dispatch. Внутренние
карточки принятого PLAN идут последовательно в одном worktree: implementer-сессия
→ runner gate → verifier. `changes_requested` даёт один card rework, plan-дефект —
один replan, local implementer — одну эскалацию в paid. После последней карточки
`phase=closing`: close-сессия без `requireChanges`, gate и `close-report.md`.
Внутренний `blocked`/`failed`/`interrupted` не запускает внешний merge; шаг
implementer без изменений — `failed` (кроме rework/escalation).

**Q5.** `assignee` и `model` карточки влияют только на implementer; явный override
всегда ведёт в paid, без override local/paid решает stack-роль. Неизвестный
агент/модель — ошибка до claim и сессии. Cost-preflight ролей и effective
implementer, а также per-agent budget mini-stack входят в 2c и проверяются до
claim/сессии.

**Resume.** Worktree, branch и base карточки durable: при живом worktree и том же
attempt resume идёт с `currentCard` (stack `retry` сохраняет attempt — D1); при
потерянном worktree или другом attempt implementing начинается с карточки 1, а
approval, PLAN и ledger сохраняются. Cross-run использует `task.stackRun`, а не
новый `runId`.

**Cancel.** Safe-boundary cancel разрешён stack-карточке в `claimed`, `running` и
`review`; для `running` — только владельцу claim или лиду, и runner проверяет
доску перед каждой новой сессией и перед commit/merge. Увидев `cancelled`, он
останавливается без сессии и merge; `card.status=cancelled`, `stack_run`
сохраняется для аудита, resume запрещён. В `review` внешний путь уже завершён —
tombstone пишется через lock/CAS, `close-report.md` остаётся байт-в-байт. В
`claimed` live-сессии нет, поэтому tombstone касается только существующего card.

**Внешний merge.** После `status=succeeded` (`phase=closing`) team читает branch и
base из card, ещё раз проверяет hash контракта и идёт тем же внешним путём, что
`flow=session`: commit, merge, post-merge gate, `submit`, `accept`. `done` ставится
только после `verification.status=passed` и успешного post-merge gate; сам stack
commit/merge/accept не вызывает. Worktree и branch живут до завершения внешнего
пути: `keepWorktrees`, merge-провал и rollback работают как у session-пути;
отсутствующий worktree или несовпадающие branch/base — `blocked` без merge. Если
внешний путь не видит изменений, карточка уходит в `blocked` («a human must retry
or reset»), а не в `review`.

**Изоляция.** Две stack-карточки в одном прогоне независимы: провал одной не
валит соседнюю; упавшая остаётся `blocked`, успешная получает `done`, прогон
возвращает exit 2, `team.json` отражает обе.

**Стоимость.** Ledger сессий — `card.json.usage` с состояниями `pending`/`complete`:
перед платной сессией резервируется уникальный `usageKey`
(`<stackRun>/<taskId>/<n>`) как `pending` (без `sessionId`), после неё тот же ключ
переходит в `complete` с `sessionId` и стоимостью. `pending → complete` —
единственный переход, повторный complete той же сессии идемпотентен, чужой —
`invalid_checkpoint`; неизвестное не выдаётся за `$0`.
`team.json.summary.appliedUsageKeys` — exactly-once набор уже схлопнутых
complete-ключей (отсутствие = `[]`, битый/дубликат = `invalid_checkpoint`),
поэтому прошлый ledger входит в cap ровно один раз. `--max-cost` — агрегатный
порог остановки: проверяется перед каждой платной сессией над
`workCost + leadCost` и per-agent `budget`; unknown-трата останавливает прогон;
перелёт одной сессии возможен, жёсткий потолок не обещается.

## Граф: `--board-graph`

Read-only представление того же графа, который исполняет `--team-run`:

```bash
deus --board-graph [--board-team <name>] [--board-status <csv>] [--json]
```

- Доска открывается read-only: ничего не создаёт, не мигрирует и не пишет события.
  Без доски — `board: not created yet` (exit 0); с `--json` — пустой граф
  `boardCreated: false`.
- `--board-team <name>` — фильтр по имени команды; неизвестная команда —
  `not_found`, exit 1. Без флага — все команды.
- `--board-status <csv>` — фильтр по статусам (все восемь, включая
  `awaiting_spec`). Фильтр — проекция уже построенного графа: ready, слои и циклы
  считаются по полной доске, затем убираются узлы без нужного статуса; скрытые
  зависимости помечаются `(hidden)`. Неизвестный статус — `invalid_input`, exit 1.
- `--json` — тот же граф машиночитаемым объектом: `version`, `boardCreated`,
  `teams[].nodes/edges/layers/ready/waiting/unresolved/cycles/missingDependencies`,
  диагностика — `diagnostics` (`cycle`, `missing_dependency`,
  `invalid_dependency_json`). Печатается только объект, сообщения идут в stderr;
  обязательных полей `flow`/`stack_run` граф не добавляет и в 2b — контракт
  phase 1 сохраняется. Граф read-only работает и на v6 без миграции.
- Текст: `team <name> (<teamId>) — <status>`, затем `ready (N)`, слои (`layer 0:`
  и т.д.), `waiting (N): ждёт зависимости`, `unresolved (N):`, блок mermaid
  (`flowchart TD`, узлы `n0`, `n1`, …). Графическое `waiting` — задачи, ждущие
  зависимости, а не `waiting` из итоговой строки команды.
- Ready — тот же предикат, что у `selectReadyTasks`: `backlog` со всеми выполненными
  зависимостями или `claimed` с истёкшим лизингом; порядок — `priority` desc,
  `createdAt` asc. Граф не дублирует предикат: общий `board-ready.ts` используют и
  раннер, и граф (см. C15).
- Exit: `0`, если граф чист; `1`, если есть диагностика (цикл, отсутствующая
  зависимость, битый `depends_on_json`) — сам граф при этом всё равно печатается.


---

К обзору V2: [../README.md](../README.md). Карта документов: [INDEX.md](../../../INDEX.md).
