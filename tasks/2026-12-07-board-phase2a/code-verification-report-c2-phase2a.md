# Code verification — C2 (phase 2a): Board API `flow`/`stack_run` и расширенные переходы

> Task: `2026-12-07-board-phase2`, этап 2a, карточка C2
> Baseline: HEAD `9e1a07c` + C1–C2 (рабочее дерево)
> Дата проверки: 2026-12-07
> Проверял: verifier (независимо, код не правился)

## Verdict

**fail**

```text
Defect class: code
```

Реализация C2 по составу API и по большинству переходов соответствует PLAN C2 и
SPEC §6.3/§7.3. Блокирующая причина `fail`: полный `npm test` красный
(1 падение из 842) — изменён текст ошибки для `await-spec` из `running`
session-карточки, тогда как затронутый test (`src/__tests__/v2/cli-board.test.ts`,
не входит в Files карточки и не обновлён) ожидает фразу phase 1. Acceptance
SPEC §11.6 (`npm test` — exit 0) не выполнен, поведение phase 1 в наблюдаемом
CLI-выводе изменилось без необходимости.

> **Актуальный статус: pass — см. раздел «Re-verify (2026-12-07)» в конце.**

## Команды и evidence

| # | Команда | Exit | Хвост / число |
|---|---|---|---|
| 1 | `git log --oneline -5` / `git rev-parse HEAD` | 0 | HEAD `9e1a07c`, сверху C1–C2 не закоммичены |
| 2 | `git status --short` | 0 | `M src/v2/board.ts`, `M src/v2/store.ts`, `M src/__tests__/v2/board.test.ts`, `M src/__tests__/v2/lead.test.ts`, `?? PLAN.md`, `?? SPEC.md` — ровно ожидаемый набор |
| 3 | `git diff --stat` | 0 | 4 файла, +1212/−34 |
| 4 | `git diff --check` | **0** | пробельных ошибок нет |
| 5 | `npm run typecheck` (`tsc --noEmit`) | **0** | без вывода ошибок |
| 6 | `node --import tsx --test src/__tests__/v2/board.test.ts src/__tests__/v2/lead.test.ts` | **0** | `tests 91 / pass 91 / fail 0` |
| 7 | `npm test` (полный) | **1** | `tests 842 / pass 841 / fail 1` — см. дефект ниже |
| 8 | Smoke на временной v7 DB (`/tmp/opencode/deus-smoke-*`, inline tsx) | **0** | `SMOKE_OK user_version=7`, `flow`/`stack_run` в `PRAGMA table_info` |
| 9 | `grep -n "attachStackRun\|detachStackRun\|setFlow\|resetStack\|recoverStack" src/v2/board.ts` | 0 | интерфейс: 162/164/166/168/170; реализация: 572/616/641/669/710 |

Полный вывод `npm test` — `/tmp/opencode/deus-npm-test.log`.

## Блокирующий дефект (code)

```text
✖ rejects await-spec and spec-ready outside their status
AssertionError: /error: invalid_transition: cannot await spec for a task in status running/
actual: 'error: invalid_transition: a session-flow task cannot await spec while running'
  at src/__tests__/v2/cli-board.test.ts:1234
```

- Тест phase 1 создаёт **session**-карточку из `running` и ждёт
  `invalid_transition` с прежней формулировкой. Новый код в
  `board.ts:1099-1105` сначала отдельно ловит `flow=session` и бросает новый
  текст «a session-flow task cannot await spec while running».
- Статус/exit code не изменились (`invalid_transition`, CLI exit 1), ломается
  только наблюдаемый текст ошибки — но именно он закреплён существующим
  тестом. `cli-board.test.ts` не входит в Files карточки C2 и не обновлялся,
  то есть регрессия не замечена исполнителем.
- Карточкой не требуется менять формулировку: C2 говорит лишь «из `claimed` —
  `invalid_transition`» и «из `running` — только stack-flow…». Достаточно
  оставить прежний generic-текст для session-flow running-ветки (например,
  `cannot await spec for a task in status ${row.status}`), не обновляя phase-1
  тест. Альтернатива — обновить `cli-board.test.ts`, но это правка теста вне
  Files карточки, поэтому предпочтительнее код.
- Acceptance SPEC §11.6 (`npm test` exit 0) и «phase-1 не сломана» в текущем
  виде не выполнены.

## Acceptance C2 по пунктам

| Пункт C2 / SPEC | Результат | Evidence |
|---|---|---|
| default `session`, `stack`, `stack_strict`; invalid flow → `invalid_input` | PASS | `board.test.ts:1422-1439`; API-тест создаёт все три значения, `bogus` отклонён; smoke подтверждает `flow` в строке |
| attach: только stack-flow, только `running`, `run-` id, только `NULL` или тот же (идемпотентно), другое — `invalid_transition`, status не меняется | PASS | код `board.ts:572-614`; тест `board.test.ts:1441-1488`: backlog/session → `invalid_transition`, `not-a-run` → `invalid_input`, повтор не даёт второго `task/stack-attached`, другой run отклонён, статус остаётся `running` |
| detach: только `backlog`/`blocked`, очищает `stack_run`, событие `task/stack-detached`, flow сохраняется | PASS | `board.ts:616-639`; тест `1490-1512` (из `running` ошибка, после `block` — успех, `stackRun=undefined`, flow `stack`) |
| setFlow: только `backlog`+`stack_run=NULL`, иначе `invalid_transition`; идемпотентный no-op; событие `task/flow-changed` | PASS | `board.ts:641-666`; тест `1514-1564` (включая `bogus` → `invalid_input`, `running`, `blocked` и `backlog` с `stack_run` отклонены, после detach разрешено; повтор без второго события) |
| awaitSpec из `running`: только stack-flow, token или лид, `stackRun === stack_run`, очищает claim/lease/execution; `not_owner`/`invalid_transition` | PASS | `board.ts:1085-1141`; тест `1566-1606` (worker без токена → `not_owner`, чужой run → `invalid_transition`, успех lead+token+run: claim_token/execution/lease очищены, одно событие, `previousStatus=running`); `claimed` и session-running отклонены (`1608-1625`) |
| phase-1 `awaitSpec` из `backlog` не изменён | PASS | существующие тесты `board.test.ts:588-650` зелёные; в диффе ветка `backlog` не тронута (только `running` добавлен) |
| markSpecReady: `stackRun` обязан совпасть, `specHash`/`approvalMode` — только payload, `attempt` не меняется, phase-1 без options | PASS | `board.ts:1143-1182`; тест `1627-1663` (чужой run → `invalid_transition`, статус остаётся `awaiting_spec`; payload `{previousStatus, specHash, approvalMode}`; `attempt` равен исходному); phase-1 путь `markSpecReady(id, actor)` не изменён (дифф — только guard/payload) |
| resetStack: `backlog`/`blocked` → `stack_run=NULL`, `blocked`→`backlog`, чистка reason/verification/result/execution, `attempt` не меняется; из `running`/`awaiting_spec` — `invalid_transition` | PASS | `board.ts:669-708`; тест `1665-1714` (оба пути, `attempt` совпадает, поля очищены, событие `task/stack-reset`), запреты `1716-1742` |
| recoverStack: `running`/`blocked` → `backlog`, `stack_run` и `attempt` сохранены, claim/lease/execution/reason/verification/result/artifacts очищены, `task/stack-recovered`; повтор на `backlog` — no-op без второго события; запреты из `awaiting_spec`/`review`/`cancelled`/`done`/session | PASS | `board.ts:710-755`; тесты `1744-1797` (running), `1799-1820` (blocked), `1822-1877` (все запреты); идемпотентность проверена счётчиком событий |
| retry/cancel/done сохраняют `flow`/`stack_run` | PASS | методы `retry`/`cancel`/`accept` не трогают эти колонки; тест `1879-1911` |
| атомарность и одно событие на переход; нет второго writer | PASS | все мутации в `this.write(...)` = `BEGIN IMMEDIATE` (`board.ts:410-412`); в каждом методе ровно один `recordEvent`, идемпотентные ветки возвращаются до записи; `board.ts` не импортирует `card-checkpoint`/fs для `card.json` (grep: только комментарии) |
| границы: C3+ не начаты; phase-1 не сломана | частично | `src/v2/card-checkpoint.ts` и `card-stack.ts` отсутствуют — C3+ не начаты; `cli.ts`/`team.ts` не изменены; **но** phase-1 CLI-тест красный (см. дефект) |

## Регрессии и контракты (проход G)

- `BoardTask.flow` стал обязательным: единственное вынужденное обновление —
  `lead.test.ts:22` (+`flow: "session"` в тестовом билдере). Typecheck 0
  подтверждает, что других конструкторов `BoardTask` нет.
- Сигнатуры `awaitSpec`/`markSpecReady` расширены optional-опциями — обратная
  совместимость сохранена; единственный production-вызов `cli.ts:1589/1592`
  передаёт старую форму. Typecheck 0.
- `store.ts` (C1): `SCHEMA_VERSION=7`, rebuild с `flow`/`stack_run`, partial
  index; smoke подтвердил `user_version=7` и колонки. Read-only v6 покрыт
  `cli-board.test.ts`, но соответствующая часть полного прогона зелёная
  (единственное падение — сообщение await-spec).
- **Негативная регрессия:** текст ошибки `await-spec` для session-running
  изменился; phase-1 тест `cli-board.test.ts:1234` падает. Это не косметика:
  acceptance требует зелёный `npm test`.
- Деградация зависимостей: Board работает только с SQLite; при ошибке
  транзакции изменения откатываются, исключения не проглатываются (`CardError`
  вне scope). Скрытого глобального состояния не добавлено — состояние в
  `board.db`, writer один.
- Контракты событий: payload `task/stack-attached` `{stackRun}`,
  `task/stack-detached` `{reason, previousStackRun}`,
  `task/flow-changed` `{previousFlow, flow}`,
  `task/stack-reset` `{reason, previousStatus, stackRun}`,
  `task/stack-recovered` `{reason, previousStatus, stackRun}`,
  `task/spec-ready` `{previousStatus, specHash?, approvalMode?}` — согласованы
  с PLAN C2. Замечание (не блокер): `attachStackRun` пишет actor через
  `actorOf(claimToken ?? "team")`, то есть при отсутствии токена actor =
  `"team"`; ownership для attach не проверяется (SPEC §7.3 не требует).
  `detachStackRun` не запрещает session-flow карточку — событие запишется,
  вреда нет, но это лишний no-op; PLAN запрета не задаёт.

## Безопасность / качество (проход H)

- Отладочного мусора, `console.log`, TODO без владельца в диффе нет.
- Guard'ы бросают `BoardError` до UPDATE/INSERT и до `recordEvent`.
- Diff не выходит за границы C2 (board.ts, тесты board/lead, store.ts — C1).
  `cli.ts`/`team.ts` не тронуты; `card-checkpoint.ts`/`card-stack.ts` не
  созданы.
- Платных/live-вызовов не запускалось; smoke — локальная временная БД.

## Что не проверено и почему

- **Полный `npm test`** — запускался, exit 1 по одной описанной причине; остальные
  841 тест зелёные.
- **Крэш-окна между `card.json` и board** — C3/C8, файлов checkpoint ещё нет;
  на уровне Board проверены только атомарность транзакции и идемпотентность
  методов, но не сценарий kill -9.
- **CLI `set-flow`/`reset-stack`/`--board-flow` и team-маршрутизация** — C4/C8,
  не входят в C2 и не проверялись.
- **Реальный процесс `--board-task await-spec` для stack-карточки** — C4/C5;
  проверен только API-путь; CLI-путь для session-карточки проверен полным
  тестом (и дал падение).
- `--board`-видимость `flow`/`stack` — C10, не проверялась.

## Рекомендация

1. В `awaitSpec` для `running` + `flow=session` вернуть прежний текст
   (`cannot await spec for a task in status ${row.status}`) **или** явно
   расширить Files C2 и обновить `cli-board.test.ts:1234`. Предпочтительно
   первое: поведение не меняется, phase-1 тест остаётся нетронутым.
2. После правки повторить `npm test` (ожидается 841/841) и
   `npm run typecheck`.
3. Блокер один; остальные пункты C2 можно принимать после зелёного полного
   прогона.

---

## Re-verify (2026-12-07): после rework

### Что изменилось

Единственный блокер из первой проверки закрыт: в `awaitSpec` ветка
`running` + `flow=session` снова бросает phase-1 формулировку.

```text
1094:          throw new BoardError(
1095:            "invalid_transition",
1096:            `cannot await spec for a task in status ${row.status}`,
1097:          );
...
1099:      if (row.status === "running") {
1100:        if (row.flow === "session") {
1101:          throw new BoardError(
1102:            "invalid_transition",
1103:            `cannot await spec for a task in status ${row.status}`,
1104:          );
```

- Тип ошибки не изменился: `BoardError("invalid_transition")`.
- Stack-ветка `running` прочитана и сравнена с первой проверкой: порядок
  `assertOwnerIfLive` → проверка `stack_run === options.stackRun` → UPDATE с
  очисткой `claim_token`/`lease_until`/`execution_ref` → одно событие
  `task/awaiting-spec` с `previousStatus` — без изменений.
- `cli-board.test.ts` не правился (`git status` показывает те же 4 файла, что и
  до rework, тестовый файл CLI в них отсутствует).

### Команды и evidence (re-verify)

| # | Команда | Exit | Хвост / число |
|---|---|---|---|
| 1 | `grep -n "cannot await spec for a task in status" src/v2/board.ts` | 0 | строки 1096 и 1103 — generic-текст в обеих точках отказа |
| 2 | `node --import tsx --test board.test.ts lead.test.ts cli-board.test.ts` | **0** | `tests 138 / pass 138 / fail 0` |
| 3 | `npm test` (полный) | **0** | `tests 842 / pass 842 / fail 0 / cancelled 0 / skipped 0 / todo 0` |
| 4 | `npm run typecheck` | **0** | `tsc --noEmit` без ошибок |
| 5 | `git diff --check` | **0** | пробельных ошибок нет |
| 6 | `git status --short` | 0 | `M board.ts`, `M store.ts`, `M board.test.ts`, `M lead.test.ts`, `?? PLAN.md`, `?? SPEC.md` — границы C2 те же |
| 7 | `ls src/v2/card-checkpoint.ts src/v2/card-stack.ts` | — | файлов нет: C3+ не начаты |

Полный вывод — `/tmp/opencode/deus-npm-test-reverify.log`.

### Итог re-verify

- `cli-board.test.ts:1234` проходит без правки теста; phase-1 наблюдаемый текст
  восстановлен.
- Полный прогон зелёный: **842/842, exit 0**; typecheck 0; `git diff --check` 0.
- Stack-ветка `awaitSpec` не изменилась (код прочитан, C2-тесты `1566-1606`,
  `1608-1625` зелёные).
- Границы C2 соблюдены: изменены только `board.ts`/`store.ts` и тесты
  board/lead; CLI/team не тронуты; C3+ модулей нет.
- Ранее отмеченные не-блокирующие замечания (`actorOf(claimToken ?? "team")` в
  attach, detach без flow-гарда) остаются как наблюдения; SPEC/PLAN их не
  запрещают.

**Verdict: pass**

```text
Defect class: none
```

Ранее незакрытые пункты «не проверено» (крэш-окна C3/C8, CLI C4/C8, `--board`
C10, live-прогоны) остаются вне scope C2 и не влияют на эту приёмку.
