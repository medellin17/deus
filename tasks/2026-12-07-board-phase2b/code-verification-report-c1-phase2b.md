# Code verification — C1 phase 2b: generic advisory lock + `withCardLock(expectedFileHash)`

> Task: 2026-12-07-board-phase2b
> Scope: C1 (`SPEC.md` §15, §11.7; `PLAN.md` C1, строки ~293–381)
> Baseline: HEAD `ded3253` + C1 в рабочем дереве (не закоммичен)
> Date: 2026-12-08
> Verifier: subagent (independent)

## Verdict

**pass**

Defect class: none

C1 соответствует SPEC §15/§11.7 и карточке PLAN C1. Все acceptance-пункты
карточки покрыты кодом и executed-проверками. Границы соблюдены: C2 не начат,
SPEC/README/инварианты не менялись, C1 отмечена done.

## Изменённые файлы (scope)

```
 M src/__tests__/v2/card-checkpoint.test.ts | 258 ++++++++++++++
 M src/__tests__/v2/lock.test.ts            |  64 ++++++
 M src/v2/card-checkpoint.ts                | 143 +++++++++
 M src/v2/lock.ts                           | 325 ++++++++++++++++++------
```
Untracked: `SPEC.md`, `PLAN.md` (активная задача 2b; ожидаемо).
`git diff --name-only` не содержит README/`SYSTEM_INVARIANTS.md`/`package.json`.

## Исполненные проверки

| # | Команда | Exit | Итог |
|---|---|---|---|
| 1 | `node --import tsx --test src/__tests__/v2/lock.test.ts src/__tests__/v2/card-checkpoint.test.ts` | 0 | tests 67 / suites 11 / pass 67 / fail 0 |
| 2 | `node --import tsx --test src/__tests__/v2/team.test.ts` | 0 | tests 110 / pass 110 / fail 0 |
| 3 | `node --import tsx --test src/__tests__/v2/card-stack.test.ts src/__tests__/v2/http-socket.test.ts` | 0 | tests 43 / pass 43 / fail 0 |
| 4 | `npm run typecheck` (`tsc --noEmit`) | 0 | без вывода ошибок |
| 5 | `git diff --check` | 0 | пробельных ошибок нет |
| 6 | `npm test` (весь набор `src/__tests__/**/*.test.ts`) | 0 | tests 997 / pass 997 / fail 0 / cancelled 0 / skipped 0 |
| 7 | Smoke read-only: `node --import tsx --test --test-name-pattern "without creating .deus" src/__tests__/v2/cli-board.test.ts` | 0 | 4/4 pass, `.deus` не создаётся |
| 8 | Внешний cross-process probe (`/tmp/opencode/c1_probe.ts`, 8 конкурирующих процессов над stale lock, не в репозитории) | 0 | `WINNERS=1 LOSERS=7`, owner на диске = pid победителя, `tookOverStale=true` |

Прочие grep-проверки:
- `grep -rn "withCardLock|cardLockPath|expectedFileHash|CardBusyError|acquireFileLock" src/` (без тестов) → только `src/v2/card-checkpoint.ts` (импорт и определение) и `src/v2/lock.ts`; **ни одного call-site** в `card-stack`/`team`/`cli` — C2 не подключён.
- `grep -n "console\.|TODO|FIXME|debugger"` в изменённых файлах → пусто.

## Acceptance C1

### `acquireFileLock` (src/v2/lock.ts)
- [x] **tmp + hard-link**: `tryCreate` пишет payload в `<file>.<pid>.<now>.tmp`, затем `fs.linkSync(tmp, file)`; `EEXIST` → false, ошибки hard-link (`EPERM/ENOTSUP/EACCES`) → понятная ошибка. Payload появляется атомарно (без пустого видимого lock). Подтверждено чтением кода и тестом `creates the file, its parent directory and releases it`.
- [x] **stale takeover через `rename`, ровно один победитель**: `stealFile` делает `fs.renameSync(file, grave)`, проигравшие получают `ENOENT` (`{stolen:false}`). Внешний 8-процессный probe: ровно 1 победитель, остальные busy.
- [x] **живой pid не вытесняется**: при readable owner с живым pid `isOwnerAlive` → busy (или ограниченное ожидание при `waitMs>0`). Тест `takes over a dead owner and refuses a live one without waiting` (повторный захват своим же живым pid → busy < 1000 ms).
- [x] **release только владельцем**: `releaseFile` сравнивает owner на диске через `sameOwner`; rewritten/чужой lock не удаляется. Тест `does not release a lock rewritten by another owner`.
- [x] **нечитаемый owner**: `readRawOwner` различает `missing/unreadable/readable`; unreadable моложе grace → busy, старше → takeover. Тесты в `acquireProjectLock` (fresh unreadable busy, старый → steal).
- [x] **ambiguous fail-closed**: `classify(...)→"ambiguous"` всегда бросает busy, не вытесняет.

### `acquireProjectLock` (регрессия `run.lock`)
- [x] Прежний путь `.deus/run.lock`, payload `{pid, runId, kind}`, `RunBusyError`, `tookOverStale` сохранены: `acquireProjectLock` строит `RunLockOwner`, зовёт `acquireFileLock`, а `sameOwner` сравнивает `pid+runId`, `onTakeover → markCrash`. Наследие (`team.lock`) проверяется до захвата.
- [x] Старые тесты `run.lock` зелёные (входят в п.1: 6 тестов `acquireProjectLock`) + весь `npm test` 997/997.

### `cardLockPath` / `CardBusyError` (src/v2/card-checkpoint.ts)
- [x] Путь `.deus/runs/<stackRun>/<taskId>/card.lock`; рядом с `card.json` (`path.dirname` совпадает), не в worktree, не в `board.db`. Тест `builds card.lock next to the card...`.
- [x] Read-only не создаёт `.deus`: `cardLockPath`/`cardDirFor` только валидируют идентификаторы и строят путь без `mkdir`; `mkdir` есть только в `acquireFileLock` (write-path). Тест подтверждает `!existsSync(.deus)`; smoke п.7 — 4/4.
- [x] `CardBusyError extends CardCheckpointError` с кодом `invalid_checkpoint`; сообщение содержит pid владельца.

### `withCardLock`
- [x] **lock до snapshot**: `acquireFileLock` вызывается до `readCard`; `expectedFileHash` сравнивается с реально видимым под lock состоянием.
- [x] **`expectedFileHash`**: строка → сверка `snapshot.fileHash`, `undefined` (в т.ч. опция опущена) → «файла быть не должно». Расхождение/наличие/пропажа → `CardConflictError`. Тесты: stale hash, `undefined`, omitted, файл исчез.
- [x] **нереентерабельность**: `rejectImmediately: held.pid === process.pid` → busy, не ожидание (тест `< 1000 ms`, плюс nested-вызов внутри callback).
- [x] **sync `Atomics.wait`, 5 c / 25 ms**: `CARD_LOCK_WAIT_MS=5000`, `CARD_LOCK_POLL_MS=25`, `sleepSync` через `Atomics.wait` на общем буфере; async-API не введён.
- [x] **нечитаемый < grace → busy, > grace → takeover**: `CARD_LOCK_GRACE_MS=60000`; тесты `fails fast ... instead of waiting out the grace period` (busy < 1000 ms, файл не изменён) и `takes over ... past the grace period using mtime` (`utimes` −120 s).
- [x] **ambiguous → fail-closed**: lock с чужим `taskId` → `CardBusyError` / «cannot attribute», файл байт-в-байт не изменён (тест).
- [x] **release в `finally`**: `finally { lock.release(); }`; тест `releases the lock when the callback throws`.

### Границы
- [x] Lock не держится во время executor/gate/git: в C1 у `withCardLock` нет ни одного вызова в раннере; API только для C2.
- [x] Writer'ы C2 не подключены: grep не нашёл `withCardLock` в `persist`/`cancel`/`spec-ready`/`card-stack`/`team`/`cli`.
- [x] Формат `card.json` не тронут (правки только в lock-слое; `writeCardFile`/`readCard` не менялись).
- [x] C1 отмечена `[x] done — 2026-12-08`; C2 **без** `Status:` — не начат.
- [x] SPEC/README/`SYSTEM_INVARIANTS.md`/`package.json` не изменены; `SPEC.md`+`PLAN.md` — untracked активные доки задачи 2b.

## Регрессионный анализ (G)

- **Кто вызывает `lock.ts`**: `acquireProjectLock` и его потребители (team/pipeline/swarm start) — поведение и ошибки сохранены; `RunLock` (форма возврата) не изменён, добавлен только generic-слой. Полный `npm test` 997/997 (+17 новых тестов относительно базы) — регрессий нет.
- **Контракты**: `RunLockOwner` расширен опциональным index-signature, `RunLock`/`RunBusyError` совместимы. Новые `fileHash`-семантики касаются только нового `withCardLock`, старые `readCard`/`writeCard` не менялись.
- **Скрытое состояние**: модульный `SLEEP_BUFFER` — побочный эффект импорта без I/O; на read-only пути (п.7) `.deus` не создаётся.
- **Деградация**: hard-link на несовместимой ФС → явная ошибка (как и раньше для `run.lock`); нечитаемый/битый lock не блокирует навсегда (grace/takeover), неоднозначный — fail-closed.
- **Чужой код не переформатирован**: диффы минимальны, `git diff --check` 0.

## Наблюдения (не блокируют C1)

1. **Названия helper'ов.** PLAN предлагал `tryCreateLockFile/readLockOwner/stealLockFile`; реализованы `tryCreate/readRawOwner+readOwner/stealFile` с сохранением прежних имён `tryCreate`/`isAlive` и поведения `run.lock`. Это допустимая реализация пункта «выделить в общий слой».
2. **Тест «only one contender proceeds»** — внутрипроцессный (проверяет `rejectImmediately`/реентерабельность), а не два конкурентных процесса. Настоящую гарантию «ровно один победитель» в C1 доказывает не repo-тест, а мой внешний probe (п.8, 1/8). Cross-process 30-раундовый probe из §11.7 (`bothWin=0`) относится к общему DoD 2b (C2/C3), не к C1.
3. **`runId: stackRun`** в card owner дублирует `stackRun`; безвредно (сравнивается в `sameCardOwner`).
4. **Опущенный `expectedFileHash` == «файла быть не должно»** — по PLAN C1; для C2 это footgun (writer обязан явно передавать hash), но поведение задокументировано и покрыто тестом.

## Что не проверено

- Не запускался 30-раундовый cross-process RMW-probe из §11.7 (`bothWin=0`, `torn=0`) — это предусловие/DoD C2/C3, а не C1; в C1 lock ни к одному writer'у не подключён, поэтому реальный RMW-сценарий проверить нельзя.
- Не проверялась работа на несовместимой ФС (hard-link `EPERM/ENOTSUP`) — только чтение кода ветки ошибок.
- Не проверялось поведение при реальном SIGKILL между `rename` и `link` — структурно покрыто `try/finally` и повторным `tryCreate`, эмпирического теста нет.
- Межпроцессный probe (п.8) — ad-hoc скрипт в `/tmp/opencode`, в репозиторий не добавлен (по ограничению «только отчёт»).
