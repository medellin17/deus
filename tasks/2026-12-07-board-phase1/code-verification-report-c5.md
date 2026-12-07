# Code verification — C5 phase 1 (`awaiting_spec`)

> Task: `2026-12-06-board-ideas` — C5 «Доска: `awaiting_spec`, `await-spec`, `spec-ready`»
> Baseline: HEAD `60c3c8f` + C1–C5 (working tree)
> SPEC: §5.3, §8, §9 (`awaiting_spec`)
> PLAN: `Status: accepted — phase 1`, card C5
> Date: 2026-12-06
> Verdict: **pass**
> Defect class: **none**

## 1. Команды и exit codes

| Команда | Exit | Числа/хвост |
|---|---|---|
| `npm run typecheck` | 0 | `tsc --noEmit`, ошибок нет |
| `node --import tsx --test src/__tests__/v2/board.test.ts src/__tests__/v2/cli-board.test.ts` | 0 | `tests 88 / pass 88 / fail 0 / skipped 0` |
| `npm test` (полный прогон, лог `/tmp/deus-test-c5.log`) | 0 | `tests 805 / suites 121 / pass 805 / fail 0 / skipped 0 / todo 0` |
| `git diff --check` | 0 | вывод пуст |
| `git status --short` | — | только C1–C5 (см. §5) |

Ручной smoke (временный каталог, без платных прогонов, `openBoard` + `--board`/`--board-message`):

```text
parked.status= awaiting_spec attempt= 1 claim= undefined lease= undefined exec= undefined
events-after-await= ["task/created","task/awaiting-spec"]
ready-ids= ["bt-…"] parked-ready? false
--- board ---
team main (team-…) — active
  awaiting spec:
  bt-… needs spec (attempt 1) @alice
  approve: deus --board-task spec-ready --board-id bt-…
    note [me, …]: write the spec first

  [backlog] bt-… ordinary (attempt 1)
```

`spec-ready` smoke (со «старыми» claim/lease/execution/attempt/summary/artifacts):

```text
status= backlog attempt= 7 claim= undefined lease= undefined exec= undefined summary= keep artifacts= ["a.log"]
events= [["task/created",…],["task/awaiting-spec",{"previousStatus":"backlog"}],["task/spec-ready",{"previousStatus":"awaiting_spec"}]]
repeat-error= invalid_transition
wakes-for-task= 0
```

## 2. Acceptance C5 (SPEC §5.3, §8.1, §9)

| Пункт | Статус | Evidence |
|---|---|---|
| `BoardStatus += awaiting_spec`; `list` принимает статус | ПОДТВЕРЖДЕНО | `src/v2/board.ts:14-22`; `board.list({ status: "awaiting_spec" })` в `board.test.ts:480-483` |
| `awaitSpec` только из `backlog`; claim/lease/execution не создаются, `attempt` не меняется | ПОДТВЕРЖДЕНО | `board.ts:858-884`; тест `board.test.ts:468-491`; smoke: attempt 1, claim/lease/exec `undefined` |
| `awaitSpec` из `claimed/running/review/blocked/done/cancelled`, повторный — `invalid_transition`, статус не меняется | ПОДТВЕРЖДЕНО | тест `board.test.ts:493-533` (все статусы + repeat) |
| Событие `task/awaiting-spec` в той же транзакции, payload `{previousStatus, reason?}`, без текста/пути SPEC | ПОДТВЕРЖДЕНО | `board.ts:878-882` внутри `this.write()` (`db.transaction(...).immediate()`); тест `board.test.ts:485-490`; smoke events |
| `markSpecReady` только из `awaiting_spec` → `backlog`; иначе `invalid_transition` | ПОДТВЕРЖДЕНО | `board.ts:886-909`; тесты `board.test.ts:535-591`; smoke `repeat-error=invalid_transition` |
| `spec-ready`: `attempt` не меняется; `result_summary`/artifacts не трогаются | ПОДТВЕРЖДЕНО | `board.test.ts:555-563`; smoke: attempt=7, summary=`keep`, artifacts=`["a.log"]` |
| `spec-ready`: claim/lease/`execution_ref` очищены | ПОДТВЕРЖДЕНО | `board.ts:898-905` (`claim_token=NULL, lease_until=NULL, execution_ref=NULL`); тест `board.test.ts:560-572`; smoke |
| `spec-ready` не читает/не пишет `SPEC.md`, без hash/approval; модель/сессия/расход не вызываются | ПОДТВЕРЖДЕНО структурно | `board.ts` не импортирует `node:fs`, executor/session/budget (`grep` по `readFile/createHash/spawn/executor/budget/session` — только комментарии); методы `awaitSpec`/`markSpecReady` — чистый SQL-переход + `recordEvent`; smoke без файла SPEC успешен |
| `spec-ready` не создаёт wake | ПОДТВЕРЖДЕНО | тест `board.test.ts:552,569-573`; smoke `wakes-for-task=0` |
| `cancel` из `awaiting_spec` | ПОДТВЕРЖДЕНО | `board.ts:835` (`awaiting_spec` добавлен в allowlist); тест `board.test.ts:593-601` |
| claim/start/submit/accept/rework/retry/block из `awaiting_spec` → `invalid_transition` | ПОДТВЕРЖДЕНО | тест `board.test.ts:603-638` |
| `--board`: блок `awaiting spec` до остальных, без дублей | ПОДТВЕРЖДЕНО | `cli.ts:1239-1258`; тест `cli-board.test.ts:994-1035` (`indexOf` блока раньше обычной, title один раз, нет `[awaiting_spec]`); smoke |
| `--board`: команда `spec-ready`, без пути SPEC/`spec: missing` | ПОДТВЕРЖДЕНО | `cli.ts:1255-1257`; тест `cli-board.test.ts:1022-1033` (`doesNotMatch /spec: missing/`, `/SPEC\.md/`) |
| Только-ждущая команда — без `(no tasks)` | ПОДТВЕРЖДЕНО | тест `cli-board.test.ts:1037-1053`; smoke |
| Заметки `task/human-message` после строки задачи, на паузе | ПОДТВЕРЖДЕНО | `cli.ts` `printNotes` в awaiting-блоке; тест `cli-board.test.ts:1055-1095`; smoke: note после task/approve |
| `--board` read-only, `.deus` не создаёт | ПОДТВЕРЖДЕНО | `showBoard` → `openBoard(projectDir, {readonly:true})` (`cli.ts:1216`); `countEvents` неизменен (`cli-board.test.ts:1034`); нет доски → `board: not created yet`, exit 0 (существующий путь, полный тест зелёный) |
| `--board-message` на `awaiting_spec`: статус не меняется, ровно `task/human-message`, `task/message` не пишется | ПОДТВЕРЖДЕНО | тест `cli-board.test.ts:1055-1095` (event types `task/created, task/awaiting-spec, task/human-message`); smoke: status `awaiting_spec` |
| `selectReadyTasks` не берёт `awaiting_spec` | ПОДТВЕРЖДЕНО | тест `cli-board.test.ts:1097-1110`; smoke `parked-ready? false`; allowlist ready — `backlog`/просроченный `claimed` (`board-ready.ts`/`team.ts`) |
| `closeTeam` отказывает при `awaiting_spec` (non-terminal) | ПОДТВЕРЖДЕНО (поведение) | `closeTeam` исключает только `done/cancelled`, `board.ts:407-409`; отдельный C6-тест не входит в C5 |

## 3. Проход F — соответствие плану

- Реализованы ровно картируемые C5 изменения: `awaiting_spec` в типе и CHECK (C4-зависимость присутствует в рабочем дереве), `awaitSpec`, `markSpecReady`, `cancel` из паузы, блок `awaiting spec` и заметки в `showBoard`.
- Контракты методов совпадают с C5: `awaitSpec(taskId, actor, options?: {reason?})`, `markSpecReady(taskId, actor)`; события `task/awaiting-spec`/`task/spec-ready` в одной транзакции.
- Scope creep не выявлен: в C5-файлах нет team-счётчика (`awaitingSpec`/`awaiting_spec=<n>`) и нет CLI-действий `await-spec`/`spec-ready` — это C6/C7.
- **Несоответствие:** нет.

## 4. Проход G — регрессии и контракты

- **Потребители изменённого кода.** `BoardStatus` расширен аддитивно; `cancel` allowlist расширен только на `awaiting_spec` — остальные статусы не затронуты. `BoardTask.dependsOnValid` — обязательное новое поле (C1), фикстура `lead.test.ts` обновлена, `typecheck` 0.
- **Контракты.** `markSpecReady` не меняет `attempt`, `result_summary`, artifacts — контракт `retry`/team не нарушен. `awaitSpec` не создаёт `claimedAt`/lease, поэтому team-ready-путь (`selectReadyTasks`, allowlist) естественно игнорирует статус.
- **Деградация.** `markSpecReady` без файла SPEC — штатный успех (phase 1 не владеет файлом). Повтор вне `awaiting_spec` — `invalid_transition`, не тихий no-op. Ошибки `BoardError` без стектрейса.
- **Скрытое состояние.** Единственный writer статусов/событий — `Board`; `awaitSpec`/`markSpecReady` используют `this.write()` (`BEGIN IMMEDIATE`), событие и `last_event_id` в той же транзакции. Второго источника истины не появилось.
- **Заметки.** `addHumanMessage` не меняет статус и не пишет `task/message`; `--board` читает только `task/human-message`.
- Регрессии: не выявлено. Полный `npm test` (805) зелёный.

## 5. Проход H — качество, границы, наблюдаемость

- **Границы диффа.** `git status --short`:
  `M src/__tests__/v2/{board,cli-board,lead,team}.test.ts`, `M src/v2/{board,cli,store,team}.ts`,
  `?? SPEC.md PLAN.md src/v2/{board-graph,board-ready}.ts src/__tests__/v2/board-graph.test.ts`.
  Это ровно C1–C5; `README.md`/`SYSTEM_INVARIANTS.md` (C8), `team-state.ts`/`cli-team.test.ts` (C6/C7) не тронуты.
- **C6 не начат.** `grep -n "awaitingSpec\|awaiting_spec=<n>\|teamExitCode" src/v2/team.ts` → только `teamExitCode` (существующая функция `team.ts:151`), ни `awaitingSpec`, ни печати `awaiting_spec=<n>`.
- **C7 не начат.** `grep -n "await-spec\|spec-ready" src/v2/cli.ts` → единственное совпадение `cli.ts:1256` — строка рендера команды `approve: … spec-ready …` в `--board`; CLI-действия `--board-task await-spec`/`spec-ready` нет.
- **Ошибки/логи.** Нет `console.log`-мусора в новых методах `board.ts`; `--board`/`--board-graph` пишут людям в stdout, диагностика графа — в `log` (stderr) (C2, вне C5).
- **Отладочный мусор/закомментированный код:** не выявлено.
- **SPEC/PLAN не тронуты по существу:** `SPEC.md`/`PLAN.md` — untracked рабочие артефакты задачи; PLAN C5 отмечена `[x] done`. Код C5 им соответствует.

### Minor (не блокируют, не меняют поведения)

1. **Отступы блока `awaiting spec`.** SPEC §5.3 показывает вложенность `  awaiting spec:` → `    bt-…` → `      approve:`. Фактический вывод — заголовок/строка задачи/`approve` на одном отступе 2 пробела. Содержимое, порядок, отсутствие дублей и путь SPEC соблюдены; формат остаётся стабильным и читаемым.
2. **Позиция заметки.** Заметка печатается после строки `approve`, а не сразу после строки задачи. Требование «после строки задачи» выполнено, содержимое на месте.

## 6. Что не проверено и почему

- **Платные/live-прогоны `--team-run`, `--swarm`** — запрещены ограничениями задачи. Team-счётчик `awaitingSpec`, `teamExitCode`/`team.json` — это C6, в C5 не входит и не проверялся как acceptance.
- **CLI-действия `--board-task await-spec`/`spec-ready`** — C7, не начаты; проверялся только API доски и рендер `--board`.
- **`--board-graph` с реальными `awaiting_spec`-строками и `--board-status awaiting_spec`** — C7 (Minor 5b плана); в C5 acceptance не входит.
- **Отсутствие вызова модели/сессии** доказано структурно (нет импортов `executor`/`session`/`budget`/`node:fs` в `board.ts`) и smoke-поведением, а не mock-шпионом: `markSpecReady` — метод `Board`, у которого нет доступа к рантайму моделей.
- **Полный `npm test`** запускался (`805/805`), вывод сохранён в `/tmp/deus-test-c5.log`; платных вызовов в нём нет (unit/integration с fake-исполнителями).

## 7. Итог

- Все команды из проверки C5 — exit 0; targeted 88/88, полный 805/805; typecheck 0; diff-check 0.
- Acceptance C5 закрыт по SPEC §5.3/§8/§9. Non-goals phase 1 не нарушены, C6/C7/C8 не начаты.
- Найдены только два Minor форматирования/позиции заметки; функциональных дефектов нет.
- **Verdict: pass.**
- `Defect class: none`
