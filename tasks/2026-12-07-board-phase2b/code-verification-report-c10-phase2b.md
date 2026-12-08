# Code verification — C10 phase 2b

- Дата: 2026-12-08
- Проект: `/mnt/disk-e/vibecoding/Project-Systems/deus`
- HEAD: `ded3253` (+ незакоммиченные C1–C10)
- Карточка: `PLAN.md` C10 (строки ~1083–1182), `Status: [x] done — 2026-12-08`
- SPEC: §3.5.7, §11.4 `(2b)`, §5 S7, §8.2, §8.3, §3.6
- Режим: только чтение кода + запуск проверок. Код/тесты/SPEC/PLAN/конфиги не менялись.

## Verdict

**pass** — C10 (внешний commit/merge/post-gate/submit/accept для stack через общий финализатор) соответствует SPEC/PLAN.
Все целевые проверки зелёные. Один прогон полного набора дал 1067/1068 из-за известного тайминг-флейка `card-lock` (не C10); повторный полный прогон — 1068/1068, изолированный `card-lock` — 3/3.

```text
Defect class: none
```

## Выполненные проверки (команда → exit → вывод)

| # | Команда | Exit | Итог |
|---|---|---|---|
| 1 | `node --import tsx --test src/__tests__/v2/team.test.ts` | 0 | tests 133 / pass 133 / fail 0 |
| 2 | `node --import tsx --test src/__tests__/v2/card-stack.test.ts src/__tests__/v2/cli-board.test.ts` | 0 | tests 147 / pass 147 / fail 0 |
| 3 | `npm run typecheck` (`tsc --noEmit`) | 0 | пусто (ошибок нет) |
| 4 | `git diff --check` | 0 | пусто (пробельных ошибок нет) |
| 5 | `npm test` (полный, прогон 1) | 1 | tests 1068 / pass 1067 / fail 1 |
| 6 | `npm test` (полный, прогон 2) | 0 | tests 1068 / pass 1068 / fail 0 |
| 7 | `node --import tsx --test src/__tests__/v2/card-lock.test.ts` ×3 | 0×3 | tests 6 / pass 6 / fail 0 каждый раз |

Хвост team-лога (релевантные C10-кейсы):
```
✔ C10: a merge conflict leaves the card succeeded and keeps branch/worktree
✔ C10: a pre-existing failing check is baseline, a newly failing one blocks
✔ C10: editing SPEC.md before the external path blocks without commit or merge
✔ C10: editing PLAN.md before the external path blocks without commit or merge
✔ C10: editing plan.json before the external path blocks without commit or merge
✔ C10: a stack card with no changes is blocked for a human, not accepted
✔ C10: one failing stack card is isolated from a succeeding one
ℹ tests 133  ℹ pass 133  ℹ fail 0
```

## Acceptance C10 (по пунктам)

### 1. `completeExternalTask` используется и session, и stack; session-поведение не изменено
- `completeExternalTask` — `src/v2/team.ts:713`. Единственный внешний путь.
- Session: вызов `team.ts:1945–1958` (`noChanges: "session"`, `baseline: taskBaseline`).
- Stack: вызов `team.ts:1509–1527` (`noChanges: "stack"`, `baseline: baseline.value`, `guard`, `cancelled`).
- Сверка с `git show HEAD:src/v2/team.ts` (строки ~1266–1400): последовательность
  `commitWorktree → no-changes(skipped)/skipped → mergeLock(mergeBranch → gateAtHead → submit(passed) → accept → cleanup)`
  и rollback-правила совпадают. Различия только аддитивные: `guard?`, `cancelled?`, параметризация baseline/no-changes.
- Session-регрессия зелёная: `team.test.ts` 133/133, включая `keeps the session path untouched when card-stack is wired`,
  `does not merge an already-merged branch again after a retry` (no-changes → review, HEAD не двигается).

### 2. Hash guard непосредственно перед commit и merge; mismatch → blocked, commit/merge не вызваны
- `input.guard?.()` → `team.ts:720`, затем `commitWorktree` → `team.ts:723`.
- `input.guard?.()` → `team.ts:750` внутри `deps.mergeLock`, затем `mergeBranch` → `team.ts:757`.
- Stack передаёт `guard: () => assertCardDocumentsUnchanged(closingSnapshot.card, cardDir)` (`team.ts:1524`);
  предварительная проверка входа в `case "succeeded"` — `team.ts:1484`.
- Mismatch ловится как `CardCheckpointError` (`team.ts:1485–1488`, `1528–1531`) и уходит в
  `blockedAfterSuccess(..., true)`: card `blocked` + board `blocked` (`team.ts:1458–1481`).
- Тесты на дрейф SPEC.md / PLAN.md / plan.json (`team.test.ts:4260–4294`) утверждают:
  board `blocked`, card `blocked`, HEAD == `headBefore`, ветка `deus/t-*` не создана — т.е. commit/merge не выполнены.

### 3. Commit/merge под `mergeLock`, rollback только своего merge
- `mergeBranch` вызывается внутри `deps.mergeLock` (`team.ts:749–757`).
- `commitWorktree` (`team.ts:723`) стоит до `mergeLock` — **как в session-пути** (`git show HEAD`), коммит идёт в
  собственный worktree/branch карточки, project HEAD меняет только merge. Это расходится с буквальной фразой карточки
  «commitWorktree, mergeBranch под mergeLock», но совпадает с более сильным DoD «идентичен session по гарантиям».
  Функционального дефекта нет (задачи идут параллельно через `Promise.all`, `team.ts:617`; коммиты — в разных worktree),
  но формулировку C10 стоит уточнить, чтобы не читалась как требование обернуть commit в lock.
- Rollback: `headBeforeMerge` из `revParse` (`team.ts:756`), `ORIG_HEAD` не используется; сброс только при
  `merge.status === "merged"` и не сдвинувшемся HEAD (`team.ts:790–804`), `already-merged` не откатывается.
  Тест `C8: cross-run reuse...` (`team.test.ts:4000–4033`) проверяет `merge rolled back` и сохранность работы.

### 4. Post-merge gate с тем же run-level baseline
- `gateAtHead(deps, baseline)` — `team.ts:657`; вызов `gateAtHead(deps, input.baseline)` — `team.ts:769`.
- `runStackTask` принимает `baseline: { value }` (`team.ts:1151–1154`) и передаёт `baseline.value` (`team.ts:1518`).
- `applyBaseline` внутри `gateAtHead` (`team.ts:667`) — pre-existing red не считается новым.
- Тест `C10: a pre-existing failing check is baseline, a newly failing one blocks` (`team.test.ts:4222–4258`):
  pre-existing red → `merged`/`verification passed`; новый red → `blocked`, `post-merge gate failed`, card `succeeded`.

### 5. `submit`/`accept` только при verification passed и post-merge gate passed; `done` только после gate; `skipped` не даёт `done`
- `merged`-ветка: `board.submit(verificationOf("passed", ...))` (`team.ts:813–821`) → `board.accept` (`team.ts:822`);
  `boardStatus: "done"` возвращается только отсюда (`team.ts:1539`).
- `accept` нет ни в `review`, ни в `blocked`, ни в `cancelled`.
- merge fail: `board.submit(verificationOf("failed", ...))` (`team.ts:832–840`), карточка остаётся `succeeded`, без accept.
- no-changes stack: только `board.block` (`team.ts:1547–1564`), без submit/accept; тест проверяет отсутствие событий
  `task/submitted` и `task/accepted` (`team.test.ts:4335–4337`).
- cancel: `cancelled` → `skipped` (`team.ts:1580–1589`), boardStatus берётся из доски (cancelled), не `done`.

### 6. merge/post-gate fail → review/blocked, card succeeded evidence, worktree/branch сохранены; retry — новая внешняя попытка
- merge conflict → `review` (`team.ts:1566–1577`), `workDir` и `branch` сохраняются; тест `team.test.ts:4184–4220`
  утверждает card `succeeded`, worktree/branch на диске, board ≠ `done`.
- post-gate fail → `blocked` через `blockedAfterSuccess(reason, false)` (`blockCard=false` ⇒ card остаётся `succeeded`);
  тест `team.test.ts:4000–4033` — `merge rolled back`, card `succeeded`, worktree/branch живы.
- Retry: `board.retry` + новый run доводит ту же карточку до accept (`team.test.ts:4038–4054`), branch/base читаются
  из durable card.

### 7. Cleanup worktree/branch только после accept/`keepWorktrees`; durable branch/base из card; mismatch → blocked
- Cleanup: `if (!options.keepWorktrees) { removeWorkdir; deleteBranch }` — `team.ts:824–827`, только в `merged`.
- У stack-пути своего `finally`-удаления worktree нет; worktree добавлен в `deps.preserveWorktrees` (`team.ts:1287`),
  чтобы run-sweep его не снёс.
- Тесты: `team.test.ts:3380` (worktree+branch удалены после accept), `3933`, `3967` (удаление только после accept).
- Durable identity: `stackFinalIdentity` (`team.ts:1115–1135`) требует `card.worktree === workDir`, существование worktree,
  наличие `worktreeBranch`/`worktreeBaseCommit`/`worktreeBaseBranch`, и `branch === deus/<basename(workDir)>`; иначе
  строка-ошибка → `blockedAfterSuccess(..., true)` (`team.ts:1502–1505`). Без угадывания.
- `C8: cross-run reuse...` (`team.test.ts:4051–4052`) подтверждает, что branch/base берутся из durable card.

### 8. no-changes stack → board blocked, card succeeded, submit/accept не вызваны
- `team.ts:1547–1564`: reason `stack produced no changes; a human must retry or reset`, `board.block`, card уже `succeeded`.
- Тест `team.test.ts:4296–4338`: board `blocked`, card `succeeded`, `merged=0`, `blocked=1`, нет `task/submitted`/`task/accepted`.

### 9. Cancel boundary до commit/merge
- Pre-finalizer: `boardCancelled(board, taskId) || options.signal?.aborted` → `skipped` (`team.ts:1490–1500`).
- Внутри финализатора: `if (cancelled())` до commit (`team.ts:721`) и до merge (`team.ts:751`), плюс `options.signal?.aborted`
  (`team.ts:752`).
- Тест `C9: a board cancel before the external finalizer stops before submit` (`team.test.ts:3788–3816`): после cancel в
  `close` результат `skipped=1`, `blocked=0`, board `cancelled`. Прямого spy «commitWorktree не вызван» нет — вывод по
  отсутствию submit/merge и статусу skipped (см. «Не проверено»).

### 10. Изоляция двух stack-карточек; внутренний stack не вызывает commit/merge/accept
- Изоляция: `team.test.ts:4340–4374` — упавшая `blocked`, успешная `done`, `merged=1`, `blocked=1`, `teamExitCode=2`,
  `team.json` содержит обе задачи (`merged` + `blocked`).
- Внутренний stack: `src/v2/card-stack.ts` импортирует из `board.ts` только `type TaskFlow` (строка 5); нет
  `commitWorktree`, `mergeBranch`, инстанса `Board`, `accept`/`submit`. Комментарий `card-stack.ts:109`: «The stack itself
  never opens the board». Внешний путь — только `team.ts`.

## Границы (scope)

- **C11 не начат.** В `src/v2/card-stack.ts:119` статус `plan_accepted` ещё присутствует; `src/v2/README.md:757,780`
  всё ещё описывает `staging 2a` / «implementing is stage 2b». Retirement staging (C11) не тронут.
- **Доки не менялись.** `git diff --name-only` по отслеживаемым файлам: только `src/...` (13 файлов), без
  `README.md`, `SYSTEM_INVARIANTS.md`, `src/v2/README.md`. `SPEC.md`/`PLAN.md` — untracked активные task-документы
  (не входят в отслеживаемый diff).
- **C10 не расширял стоимость.** Stack-результаты `costKnown: false` (`team.ts:1166`), `cost: 0` (`team.ts:1162`);
  `appliedUsageKeys` не появляется.

## Флейк `card-lock` (классификация и влияние на C13)

- Прогон 1 полного `npm test`: 1067/1068. Упал `src/__tests__/v2/card-lock.test.ts:352`
  `lets exactly one contender win a concurrent stale takeover`, ассерт на строке 372
  `winners[0]?.tookOverStale === true` (`false == true`).
- Ассерт 371 (ровно один победитель) **прошёл**; упал только флаг `tookOverStale` — под нагрузкой полного параллельного
  прогона победитель иногда захватывает lock штатным путём, а не через stale-takeover.
- Прогон 2 полного `npm test`: 1068/1068. Изолированный `card-lock.test.ts`: 3/3 прогона зелёные.
- Классификация: тайминг-чувствительный тест (resource contention), **не C10** и не дефект внешнего финализатора.
  Либо окружение/нагрузка, либо хрупкость самого теста stale-takeover.
- Влияние на C13: одиночный результат 1067/1068 нельзя трактовать как регрессию C10. C13 должен либо перезапускать полный
  прогон, либо гонять `card-lock.test.ts` изолированно/последовательно, либо стабилизировать этот тест (например, ждать
  освобождения и проверять именно stale-ветку детерминированно). Отдельного `[Major]` для C10 нет.

## Регрессии и контракты (проход G)

- Кто вызывает изменённый код: `completeExternalTask` — только внутри `team.ts` (session 1945, stack 1509), не экспортируется.
- `assertCardDocumentsUnchanged` экспортирован из `card-stack.ts:446` и используется в `team.ts:23,1484,1524` (C6/C10).
- `mergeLock` — in-process цепочка обещаний (`team.ts:2510–2518`); сериализует merge, не commit (см. п.3).
- Скрытого состояния не добавлено: baseline остаётся единственным `baselineBox.value`; второго baseline в `Deps` нет.
- Деградация: при сбое `gateAtHead` (`throw`) post превращается в `failed` (`team.ts:770–777`), merge откатывается,
  `done` не ставится — fail-closed.
- debug-мусора (`console.log`/`TODO`/`FIXME`/`debugger`) в `team.ts`/`card-stack.ts` не найдено.

## Не проверено (и почему)

1. Прямой spy на `commitWorktree`/`mergeBranch`/создание ветки в drift/cancel-тестах отсутствует. Отсутствие commit/merge
   выводится из неизменности `HEAD`, отсутствия ветки `deus/t-*` и отсутствия событий `submit`/`accept`; тесты именно это и
   ассертят. Поведение подтверждено косвенно, но не перехватом вызова.
2. Нет отдельного теста на `stackFinalIdentity` mismatch (несовпадение `card.worktree`/`worktreeBranch`/base). Логика
   fail-closed прочитана в коде (`team.ts:1115–1135`, `1502–1505`), покрытие тестом не найдено.
3. `keepWorktrees` для stack-карточки отдельным stack-тестом не покрыт; ветка `if (!options.keepWorktrees)` общая с session,
   session-тест `keepWorktrees` (`team.test.ts:1387`) зелёный.
4. Live/paid потоки и `flow=stack|stack_strict` через реальный CLI не запускались (ограничение задачи: без paid/live).
5. Межпроцессная гонка `mergeLock` не воспроизводилась (lock in-process); проверена только логика в одном процессе.
6. Корневая причина флейка `card-lock` не локализована (только воспроизведение/не-воспроизведение).

## Итог

C10 реализован через единый `completeExternalTask`, session-путь сохранён, hash guard стоит непосредственно перед
commit и merge, merge/rollback/post-gate/baseline/submit/accept/no-changes/cleanup/изоляция соответствуют SPEC §3.5.7,
§11.4 `(2b)` и PLAN C10. Целевые проверки зелёные; полный набор — 1068/1068 при повторном прогоне, единственный
сбой первого прогона — флейк `card-lock`, не относящийся к C10. Границы соблюдены (C11 не начат, доки не тронуты).

```text
Defect class: none
```
