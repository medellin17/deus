# Code verification — C2 (board phase 2c): reserve/complete на всех восьми call-site

> Task: `2026-12-08-board-phase2c`, карточка C2
> Baseline: HEAD `352ad5c` + C1 + C2 в рабочем дереве (4 файла modified; `SPEC.md`/`PLAN.md` untracked)
> PLAN: `PLAN.md` C2 (строки ~563–672, `Status: [x] done`); SPEC: §4 S1, §7.1, §9.2, A1/A5, §11.5
> Проверял: verifier (независимо). Код/тесты/PLAN/SPEC не правились, коммитов нет, live/paid не запускались.

## Verdict

**pass**

```text
Defect class: none
```

C2 соответствует карточке, `SPEC.md` (S1, §7.1, A1/A5) и DoD. Все 8 платных
сессий идут через единый `sessionWithUsage`, pending пишется durable до
`executor.run`, complete обновляет ту же запись после, `appendUsage` удалён из
`src/v2`, lock не удерживается во время сессии. Ниже — evidence и остаточные
наблюдения (не дефекты C2).

## Команды и evidence

| Команда | Exit | Хвост / число |
|---|---|---|
| `node --import tsx --test src/__tests__/v2/card-stack.test.ts` | 0 | `tests 73 / suites 12 / pass 73 / fail 0`; suite `runCardStack reserve/complete usage` — 9/9 ✔ |
| `node --import tsx --test src/__tests__/v2/card-checkpoint.test.ts` | 0 | `tests 75 / suites 10 / pass 75 / fail 0`; suite `pending/complete ledger` ✔ |
| `npm run typecheck` | 0 | `tsc --noEmit`, без вывода ошибок |
| `git diff --check` | 0 | без вывода |
| `npm test` | 0 | `tests 1083 / suites 148 / pass 1083 / fail 0`, `duration_ms 34632` |
| `grep -rn "appendUsage(" src/v2` | 1 | совпадений нет (exit 1 = clean) |
| `grep -rn "appendUsage" src/` | 0 | только тест-ассерт `src/__tests__/v2/card-stack.test.ts:1772` (намеренная negative-проверка) |
| `grep -c "await sessionWithUsage(" src/v2/card-stack.ts` | 0 | `8` |

## Проход F — соответствие C2 / DoD

### 8 call-site через `sessionWithUsage`

`grep -c "await sessionWithUsage(" = 8`; роли и шаги:

| # | Step id | role | строка |
|---|---|---|---|
| 1 | `discover` | `architect` | 942 |
| 2 | `plan` | `planner` | 1076 |
| 3 | `plan-review` | `reviewer` | 1195 |
| 4 | `implement-*` | `implementer` | 1588 |
| 5 | `verify-*` | `verifier` | 1808 |
| 6 | `card-plan-*` (replan) | `planner` | 1980 |
| 7 | `card-plan-review-*` | `reviewer` | 2060 |
| 8 | `close` | `implementer` | 2254 |

Прямых `await execute(` вне seam нет: единственный вызов — `card-stack.ts:824`
внутри `sessionWithUsage`. `appendSessionUsage` отсутствует.

Порядок в `sessionWithUsage` (карточка: cancel-guard → beforeSession → reserve →
execute → complete):

1. `assertNotCancelled(options, snapshot)` — первый guard, до pending;
2. `options.beforeSession?.(...)` — до reserve и до executor;
3. `reserveSession(...)` — `updateCard` (lock/CAS), pending durable, при cancel
   под lock → `cancelled` без сессии, при `CardConflictError` один re-read/retry;
4. `await execute(options, step, index)` — вне lock;
5. `completeSession(...)` — отдельный `updateCard`, та же запись по `usageKey`,
   conflict → один re-read/retry, `sessionID === ""` → pending остаётся.

### DoD ↔ evidence

| DoD C2 | Статус | Evidence |
|---|---|---|
| Все 8 сессий reserve pending до `executor.run`, complete той же записи | PASS | 8 call-site; fake executor читает с диска pending в `reserves a pending usage key before the session and completes it`; после — complete с тем же `usageKey` |
| `beforeSession` до reserve на каждом call-site; отказ не создаёт pending | PASS | структурно единый seam + `calls the pre-session gate before reserve and executor.run` (`pendingAtGate=0`, `pendingAtSession=1`, порядок `["gate","executor"]`); `leaves no pending when the gate denies a session` (`usage.length=0`, `calls=0`) |
| `maxCost` без hook → ошибка до reserve/executor | PASS | `requires beforeSession when maxCost is set and calls no executor`: `blocked`, `/invalid_input/`, `usage.length=0`, `calls=0`; guard стоит до `readCard`-мутаций (только read) |
| `appendUsage` не используется и удалён | PASS | `grep -rn "appendUsage(" src/v2` exit 1; `AppendUsageInput`/`appendUsage` удалены, импорт заменён на `reserveUsage`/`completeUsage` |
| Pending после падения остаётся unknown | PASS | `leaves a pending entry when the executor dies before a session`: `state=pending`, `costKnown=false`, `sessionId=undefined`, `!("cost" in entry)` |
| Retry получает новый ключ | PASS | `does not reuse a pending key on retry`: `/1` остаётся pending, `/2` complete, `/1` ровно один раз |
| Cancel сохраняет `cancelled` | PASS | `keeps cancelled status while completing an in-flight session` (cancel внутри сессии → status cancelled, usage complete); pre-existing `returns cancelled without a session` (executor не вызван) |
| `npm run typecheck` = 0 | PASS | exit 0 |

### `card-checkpoint` (C1 API, нужное для C2)

- `reserveUsage(card, input) → { card, usageKey }` — чистый, ключ
  `${stackRun}/${taskId}/${usage.length+1}`, `state=pending`, `costKnown=false`,
  без `sessionId`/`cost`.
- `completeUsage(card, usageKey, input)` — только `pending → complete`, сохраняет
  `recordedAt`/порядок; missing key → `invalid_input`; уже non-pending →
  `invalid_checkpoint`; `costKnown=false` удаляет `cost`.
- Валидация `validateUsage`: pending — без/пустой `sessionId`, без `cost`,
  `costKnown=false`; complete — непустой `sessionId`; complete known требует
  конечный неотрицательный `cost`; complete unknown — без `cost`.

## Проход G — регрессии, контракты, деградация

- **Потребитель `runCardStack`** один — `src/v2/team.ts:1345`. Он **не передаёт**
  `maxCost` в `card-stack` (team сам отказывает `cost_not_ready` при
  active-stack + `--max-cost`, `team.ts:2302`), поэтому новый guard
  `maxCost && !beforeSession` из team-пути не срабатывает и live-поведение
  `cost_not_ready` не меняется до C7.
- **Один writer `card.json`**: `reserveSession`/`completeSession` используют
  `updateCard` (`withCardLock` + `expectedFileHash` CAS). Других writers usage
  нет: `completeUsage(` вызывается только из `completeSession`
  (`card-stack.ts:760`); `writeCard(`/`initCard(` вне `card-checkpoint` — только
  `team.ts:1301` `initCard`. Строка `state: "complete"` в `src/v2` одна — внутри
  `completeUsage`.
- **CardUsage type**: `sessionId` стал optional, но complete по-прежнему требует
  непустой `sessionId` (валидатор), поэтому ослабления для complete нет; 2a
  fixture читается (`keeps the 2a fixture readable`, `version=1`).
- **Unknown ≠ 0**: pre-existing `writes unknown cost as unknown, never zero`
  (complete unknown, `"cost" in usage === false`) сохранён; pending-тест
  подтверждает отсутствие `cost`.
- **Lock не держится во время сессии**: `reserveSession`/`completeSession` —
  отдельные `updateCard`; `await execute` между ними, вне lock. Структурно
  подтверждено.
- **`onUsageRecorded`**: вызывается в `completeSession` после durable complete
  (`card-stack.ts:776`), в т.ч. на no-op той же сессии; ошибка hook не откатывает
  уже записанный `cancelled`/complete (запись durable до callback). Тестом не
  покрыт — см. «Наблюдения».
- **Контракт `flow=session`**: diff не трогает team/pipeline/session-пути.
- **Scope**: diff ровно 4 файла из `Files` карточки (`card-stack.ts`,
  `card-checkpoint.ts`, два теста) + статус C2 в `PLAN.md`; `board.db`/CLI/
  deps/`deus.json` не менялись.

## Проход H — качество

- Нет `console.log`/отладочного мусора; новые функции документированы.
- Ошибки reserve/complete не глотаются: `CardCheckpointError` → `blocked`/
  `failed` в `runCardStack` catch; сессия не открывается, если reserve упал.
- Нет нового глобального состояния; `onUsageRecorded`/`beforeSession` — optional
  seam'ы, второй писатель не добавлен.
- Новая зависимость не вводилась.

## Наблюдения (не дефекты C2, тестом не покрыты)

1. `onUsageRecorded` (C2 `Что?` п.5) реализован, но ни один тест его не
   вызывает. План явно относит semantics hook к C6 (в C2 optional/no-op), поэтому
   не блокирует C2, но фактическое поведение C6 пока не защищено.
2. Идемпотентный no-op `completeSession` (запись уже complete с тем же
   `sessionId`) не имеет отдельного теста; путь читается в коде.
3. Старый append-тест проверял `costKnown=true` с `-1/NaN/Infinity`; новый
   `rejects costKnown=true without cost` проверяет только отсутствие `cost`.
   Сама валидация в `completeUsage` сохранена (код: finite/non-negative), т.е.
   потеряно покрытие, не поведение.
4. `beforeSession` получает `usageKey`, вычисленный из pre-session snapshot; при
   conflict-retry `reserveSession` может зарезервировать другой индекс. В C2
   потребителя hook нет, на C6/C7 стоит учесть.
5. Cancel между reserve и execute (board `isCancelled`) повторно не проверяется —
   сессия может открыться после cancel, закоммиченного уже после reserve. Это
   согласуется с safe-boundary cancel 2b и требованием «lock не держится во
   время сессии»; C2 DoD этого не требует.
6. Валидатор отклоняет pending с непустым `sessionId`, но отдельного теста на
   это нет.

## Что не проверялось и почему

- Live/paid прогон не запускался (запрещено ограничениями; это C10/A10, не C2).
- Team-level reconciliation/`appliedUsageKeys`/cap — C4/C5/C7, вне C2.
- Поведение реального провайдера (пустой `sessionID`, фактический `cost`) —
  только fake executor; paid-вызовы не делались.
- Docs delta (`SYSTEM_INVARIANTS.md` C16, README) — C9, вне C2; README не
  упоминает удалённый `appendUsage`.

## Итог

Реализация C2 соответствует карточке и SPEC (S1, §7.1, A1/A5): единый
`reserve → execute → complete` на всех 8 сессиях, pending durable до сессии,
unknown не превращается в `$0`, retry не переиспользует ключ, cancel
сохраняется, `appendUsage` удалён, второй путь complete без reservation
отсутствует. Все проверки из плана зелёные (`typecheck` 0, `git diff --check` 0,
`card-stack` 73/73, `card-checkpoint` 75/75, полный `npm test` 1083/1083).
Блокирующих дефектов нет.
