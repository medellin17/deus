# Верификация C5 phase 2a — `spec-ready` stack-карточки

- **Verdict: pass**
- **Defect class: none**
- Baseline: `HEAD 9e1a07c` (phase 1 archived) + рабочий дифф C1–C5
- Scope: `PLAN.md` C5, SPEC §7.2, §7.3, §7.4, §8.3, §11.2
- Код не редактировался, коммиты не создавались, live/платные прогоны не запускались.

## 1. Выполненные проверки

| # | Команда | Exit | Результат |
|---|---|---|---|
| 1 | `npm run typecheck` | 0 | `tsc --noEmit`, ошибок нет |
| 2 | `node --import tsx --test src/__tests__/v2/cli-board.test.ts src/__tests__/v2/card-checkpoint.test.ts src/__tests__/v2/board.test.ts` | 0 | `tests 178`, `pass 178`, `fail 0`; duration ≈ 25.2 s |
| 3 | `npm test` | 0 | `tests 907`, `suites 130`, `pass 907`, `fail 0`; duration ≈ 34.2 s |
| 4 | `git diff --check` | 0 | whitespace/конфликтных маркеров нет |
| 5 | `grep -n "prepareStackSpecReady\|approveSpec\|markSpecReady" src/v2/cli.ts` | 0 | см. привязку ниже |

Ключевые точки реализации:

- `src/v2/cli.ts:1670` — `prepareStackSpecReady`;
- `src/v2/cli.ts:1715` — создание approval через `approveSpec(..., "human")`;
- `src/v2/cli.ts:1750` — stack-ветка в `runBoardTask`;
- `src/v2/card-checkpoint.ts:603` — `approveSpec` (confirm/hash/CAS);
- `src/v2/board.ts:1143` — `markSpecReady` с payload события.

### 1.1. CLI-smoke (временные проекты в `/tmp/opencode`)

Smoke запускался отдельными процессами `node --import tsx src/v2/cli.ts` на временной доске v7.

Первый `spec-ready` stack-карточки:

```json
{
  "exit": 0,
  "stdout": "task: bt-e5b1d8f04357 status: backlog",
  "phase": "planning",
  "cardStatus": "running",
  "mode": "human",
  "hashesEqual": true,
  "hashMatchesFile": true,
  "usage": 0,
  "event": "task/spec-ready",
  "payload": {
    "previousStatus": "awaiting_spec",
    "specHash": "1cdd43f71d87a59d6802bfeecb3954b3592251ceaefe748dae69371f54c87042",
    "approvalMode": "human"
  },
  "attemptSame": true
}
```

Повторный вызов при уже `backlog`:

```json
{
  "exit": 0,
  "stdout": "task: bt-e5b1d8f04357 status: backlog",
  "cardBytesSame": true,
  "eventCountSame": true,
  "boardStatus": "backlog"
}
```

Hash mismatch после approval:

```json
{
  "exit": 1,
  "stderr": "error: invalid_checkpoint: SPEC.md changed after approval; restore it or reset the stack",
  "boardStatus": "backlog",
  "approvalPreserved": true,
  "phase": "planning"
}
```

Чужой `stackRun` в card.json:

```json
{
  "exit": 1,
  "stderr": "error: invalid_checkpoint: .../card.json belongs to run run-other, not run-smoke",
  "boardStatus": "awaiting_spec",
  "cardBytesUnchanged": true
}
```

Session-карточка (`stack_run=NULL`): `exit 0`, `status=backlog`, `stack_run=null`,
`attempt` не изменён, `.deus/runs` не создан.

## 2. Acceptance C5

| Пункт | Статус | Evidence |
|---|---|---|
| Session card: прежний status-only, без файлов/`.deus`, `attempt` same | PASS | тест `keeps the phase-1 status-only behavior for a session card`; smoke: `runsDirExists=false`, `attemptUnchanged=true` |
| Stack card: `draft→confirmed` | PASS | test `confirms the SPEC...`; smoke: `Status: confirmed`, `hashMatchesFile=true` |
| `spec.hash === approval.hash` | PASS | test + smoke `hashesEqual=true` |
| `approval.mode="human"` | PASS | test + smoke `mode="human"` |
| `phase=planning`, `status=running` | PASS | test + smoke `phase="planning"`, `cardStatus="running"` |
| Доска `backlog` | PASS | test + smoke `status=backlog` |
| `attempt` не меняется | PASS | test + smoke `attemptSame=true` |
| Модель/сессия/расход отсутствуют | PASS | `usage.length=0`; `approveSpec` не пишет usage и не запускает сессию |
| Повторный `spec-ready` — no-op | PASS | test `is a true no-op...`; smoke: `cardBytesSame=true`, `eventCountSame=true` |
| Повтор при approval уже в card, доска ещё `awaiting_spec` — идемпотентно | PASS | test `is idempotent when an approval already exists...`: approval не дублируется, card bytes не меняются |
| `backlog` no-op только при точном совпадении | PASS | в backlog-ветке требуется `phase=planning` + approval; затем `approveSpec` делает hash-check. Без approval/planning — `invalid_transition`; mismatch hash — `invalid_checkpoint` (см. §4) |
| `blocked/running/review/done/cancelled` → `invalid_transition` без записи card | PASS | тест `rejects forbidden board statuses before writing the card` для всех пяти статусов; card bytes сравниваются |
| Card `cancelled` + доска `awaiting_spec` → ошибка до записи | PASS | тест `rejects a cancelled card before writing`; `board=awaiting_spec`, card bytes не изменены |
| CAS-conflict → exit 1, board не меняется | PASS (частично, см. §5) | helper-тест `rejects a stale CAS snapshot...` → `CardConflictError`; `reportBoardError` маппит `CardCheckpointError` (родитель `CardConflictError`) в exit 1 до `markSpecReady` |
| `backlog` без валидного approval/planning | PASS | тест `requires a valid approved planning checkpoint...`, exit 1, card bytes не изменены |
| `backlog` + mismatch hash | PASS | тот же тест: exit 1, `/changed after approval/`, approval сохранён, board `backlog` |
| Отсутствующий/пустой SPEC | PASS | тест `rejects a missing or empty SPEC...`: exit 1, board `awaiting_spec`, card bytes не изменены |
| Битый `card.json` | PASS | тест `rejects a broken card...`: exit 1, `/not valid JSON/`, board `awaiting_spec`, файл не перезаписан |
| Чужой `taskId` | PASS | тот же тест: `/belongs to task/`, board не изменён |
| Чужой `stackRun` | PASS | smoke: exit 1, `/belongs to run run-other, not run-smoke/`, board `awaiting_spec`, card bytes не изменены |
| Изменённые байты SPEC после approval | PASS | test + smoke: exit 1, approval сохранён, phase не сброшена |
| Card `flow` не совпадает с board `flow` | PASS | тест `rejects a card whose flow does not match the board`: exit 1, board `awaiting_spec` |
| Событие `task/spec-ready` с `specHash`/`approvalMode` | PASS | smoke payload содержит `previousStatus`, `specHash`, `approvalMode`; тест `lastEventPayload` |
| Ошибки не теряют approval | PASS | mismatch/чужой run smoke: approval остаётся, card bytes не меняются |
| C6+ не начаты | PASS | нет `src/v2/card-stack.ts`, `grep` по `runCardStack/cardStack` пуст; у C6–C12 нет `Status: [x] done` |
| Phase 1 не сломана | PASS | полный `npm test` 907/907, включая session `spec-ready` и board phase-1 тесты |

## 3. Регрессии и контракты

- **Один writer.** Доска изменяется только через `Board.markSpecReady` в транзакции; `card.json` — только через `card-checkpoint.approveSpec`. CLI оркестрирует, но не пишет чужие файлы.
- **Порядок записи.** Сначала read-only probe доски, затем `readCard`, затем confirm/hash/CAS card, затем `markSpecReady`. При ошибке card-записи доска не мутируется; при падении после approval до `markSpecReady` повторный вызов идемпотентен.
- **Контракт `markSpecReady`.** Расширенные поля опциональны; для `stack_run=NULL` вызов идёт без options, поведение phase 1 сохраняется. `attempt` и artifacts не затрагиваются.
- **Границы.** Stack-ветка включается только при `task.stackRun !== undefined`; session-карточка не читает `card.json` и не создаёт `.deus/runs`.
- **Ошибки.** `CardCheckpointError`/`CardConflictError`/`BoardError` возвращают exit 1; необработанных исключений в проверенных путях не обнаружено.
- **Отладочный мусор.** В новых путях нет `TODO/FIXME/debugger`; `console.log` — штатный CLI-вывод.

## 4. Замечание без дефекта

В C5-карточке фраза «`backlog` без approval/planning (и с mismatch hash) → `invalid_transition`»
может читаться как требование одного кода ошибки на оба случая. Фактически:

- без approval/planning → `invalid_transition`;
- mismatch hash → `invalid_checkpoint` с сообщением `SPEC.md changed after approval...`.

Это соответствует SPEC §8.3 (hash mismatch — checkpoint-ошибка с причиной), даёт тот же наблюдаемый контракт (exit 1, board/card без записи) и покрыто тестом. Дефектом не считается.

## 5. Что не проверено и почему

- **CLI-уровень гонки CAS** (внешний writer между `readCard` и `approveSpec`) не воспроизведён отдельным процессом: в CLI нет точки инъекции между чтением и записью. Проверены helper-тест `CardConflictError`, код CAS в `writeCardFile` и маппинг ошибки в exit 1 без вызова `markSpecReady`. Остаточный риск — только за пределами этих инвариантов.
- **Live/платные прогоны** не запускались по ограничению задачи; C5 по спецификации не создаёт сессий и расхода.
- **C1–C4 и C6–C12 предметно не ревьюились** — вне scope C5; их регрессии покрыты полным `npm test` и проверкой отсутствия C6+ артефактов.

## 6. Итог

C5 соответствует `PLAN.md` и acceptance §11.2/§7.2–§7.4/§8.3: stack-карточка получает подтверждённый SPEC, hash, human approval и `phase=planning` без сессии/расхода; повтор идемпотентен; запрещённые переходы и ошибки не пишут доску/card и не теряют approval; phase-1 путь не изменён. Выполненные проверки зелёные: typecheck 0, targeted 178/178, full 907/907, `git diff --check` 0.

**Verdict: pass**

**Defect class: none**
