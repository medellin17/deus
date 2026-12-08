# Отчёт верификации: C8 phase 2b (resume, lifecycle, D1)

**Verdict:** `pass`
**Defect class: none**
**Дата:** 2026-12-08
**Baseline:** HEAD `ded3253` + C1–C7 + C8 (working tree)
**Режим:** только чтение + прогон проверок; код/тесты/SPEC/PLAN не менялись; live/paid не запускались.

## 1. Команды и evidence

| # | Команда | Exit | Результат (хвост/числа) |
|---|---|---|---|
| 1 | `git diff --check` | 0 | пусто (нет whitespace-ошибок) |
| 2 | `npm run typecheck` (`tsc --noEmit`) | 0 | `> tsc --noEmit`, вывод пустой |
| 3 | `node --import tsx --test src/__tests__/v2/team.test.ts src/__tests__/v2/board.test.ts src/__tests__/v2/card-checkpoint.test.ts` | 0 | `tests 259 / pass 259 / fail 0 / duration_ms 20102.9` |
| 4 | `npm test` (`src/__tests__/**/*.test.ts`) | 0 | `tests 1054 / suites 147 / pass 1054 / fail 0 / duration_ms 32083.4` |

Целевой прогон подтверждает заявленные «259 targeted», полный — «1054/1054», typecheck — 0, `git diff --check` — 0.

Ключевые зелёные C8-тесты (из вывода #3):
- `C8: same-run resume with a live worktree continues from currentCard`
- `C8: a lost worktree restarts implementing from card 1 and keeps approval/PLAN/usage`
- `C8: another attempt starts implementing from card 1 instead of reusing the tree`
- `C8: cross-run reuse keeps stack_run, one card and the card's branch/base ledger`
- `C8: lifecycle keeps the worktree on blocked and interrupted runs`
- `C8: a cancelled card does not resume and keeps its worktree`

## 2. Соответствие C8 (проход F)

**Файлы и статус:** PLAN §C8 `Status: [x] done — 2026-12-08 (accept-удаление worktree — C10)`; C9/C10 без `Status`.

### 2.1. Same-run resume с живым worktree → `currentCard`
`team.ts:1041-1052` — при `reusableStackWorktree` `workDir = snapshot.card.worktree`; `persistStackWorktree` вызывается с `reset: !reuse = false`, прогресс не сбрасывается. `card-stack.ts` берёт `progress.currentCard` из durable card (`:1117`, `:1306`, `:1556`). Тест `:3779` (фикстура `failedCard2Run` даёт `currentCard=1`, live worktree) — `calls[0] === "implement-card-2"`, `implement-card-1` не вызывается. **ПОДТВЕРЖДЕНО.**

### 2.2. Worktree потерян / чужой / другой attempt → карточка 1, approval/PLAN/usage сохранены
`reusableStackWorktree` (`team.ts:736-762`) требует: `card.attempt === claim.attempt`, имя `t-<taskId>-a<attempt>-…` с непустым хвостом, непустые `worktreeBranch`/`worktreeBaseCommit`, путь под `.deus/worktrees` (через `realpath`), наличие в `git worktree list --porcelain`. Иначе `reuse=false` → новый worktree; `persistStackWorktree(reset:true)` обнуляет `currentCard/cardRework/cardPlanRework/gateAttempt/cardEscalated` и feedback-поля (`:791-805`), но делает `...card`, сохраняя `approval/plan/usage`.
- Lost: тест `:3806` (удалён каталог) → `calls[0]==="implement-card-1"`, `approval`/`plan` deepEqual прежним, `usage` — префикс прежнего (append-only). **ПОДТВЕРЖДЕНО.**
- Другой attempt: тест `:3839` (`board.rework` → attempt=2) → карточка 1, имя worktree `-a2-`, дерево отличается. **ПОДТВЕРЖДЕНО.**
- «Чужой» (вне `.deus/worktrees` / не git worktree) — обрабатывается кодом (prefix + `git worktree list`), но отдельного ассерта нет. **ГИПОТЕЗА по тесту, логика прочитана.**

### 2.3. Cross-run: старый `stack_run`, без второго card/attach, branch/base из card, ledger без дублей
`stackRun = task.stackRun ?? options.runId` (`team.ts:1016`); `attachStackRun` только при `task.stackRun === undefined` (`:1075-1077`). На reuse `identity` берётся из `snapshot.card.worktreeBranch/worktreeBaseCommit/worktreeBaseBranch` (`:1099-1106`), а не из `prepareWorkdir`. Тест `:3869`: новый `runIdB` → `board.getTask().stackRun === runIdA`, `readCard(runIdB)` undefined (нет второго card), branch/base equal durable, `usage.length` не изменился. Отсутствие второго attach отдельно покрыто 2a-тестом `:2925` (`stackAttachEvents === 1`). **ПОДТВЕРЖДЕНО.**

### 2.4. Lifecycle worktree
Из стека удалён безусловный `finally`-`removeWorkdir` (диф `team.ts`, хунк `@@ -914,12 +1285,6`, удалены 6 строк с `finally { … removeWorkdir … }`). Сейчас stack-worktree добавляется в `deps.preserveWorktrees` сразу после создания/reuse (`:1068`), а `sweepWorktrees` (`:2737-2747`) пропускает preserved. Удаления на `blocked/failed/interrupted/cancelled`/merge-провале нет. Тесты: blocked + interrupted (`:3920`, status blocked/interrupted, `fs.existsSync(worktree)`), cancelled (`:3976`, дерево сохранено), same-run success (`:3803`, «not deleted on success before accept»). **ПОДТВЕРЖДЕНО.**
Accept-cleanup отсутствует — по PLAN это C10 (см. §4). Не дефект C8.

### 2.5. D1: stack retry +0, session +1, reclaim/rework +1; `stack_run` сохранён
`board.ts:1044-1053`: `attempt = attempt + CASE WHEN flow = 'session' THEN 1 ELSE 0 END`. Reclaim `:807/:818` (+1), rework `:973` (`attempt + 1`). `retry` не трогает `stack_run` (UPDATE только статус/attempt/поля). Тест `board.test.ts:418` («C8/D1: stack retry keeps attempt and stack_run; session retry bumps») и team `:3787` (stack retry attempt=1). **ПОДТВЕРЖДЕНО.**

### 2.6. `succeeded` + живой worktree → 0 implement-сессий, внешняя граница, без merge
`card-stack.ts:1945-1946` — `card.status === "succeeded"` → короткое замыкание `result("succeeded", …)`, implementing не перезапускается. В `team.ts:1223-1277` (case `succeeded`) выполняется hash guard (`assertCardDocumentsUnchanged`) и `board.block(..., "card succeeded; external submit is stage 2b")`; `commitWorktree`/`mergeBranch` не вызываются. Тест `:3888-3898` — `resumeCalls.length === 0`, blockedReason `/external submit is stage 2b/`. **ПОДТВЕРЖДЕНО.**

### 2.7. Session-путь не изменён; recovery 2a сохранён
Session-ветка `runTask` (`team.ts:1291+`) не менялась по контракту карточки; полный набор тестов (включая session-parity, `:2785` «keeps the session path untouched») — 1054/1054. `flow=session` не получает `stack_run` (тест `:2802-2803`). Recovery 2a (missing-card, битый/чужой, awaiting_spec) — тесты `:2955`, `:2994`, `:3042`, `:3073` и др. зелёные. **ПОДТВЕРЖДЕНО.**

## 3. Записи worktree-полей (C4/C8 совместимость)
`card-checkpoint.ts`: optional `worktreeBranch/worktreeBaseCommit/worktreeBaseBranch` (`:162-164`), валидация «non-empty string when present» (`:359-372`), в `KNOWN_KEYS` (`:629-631`), `worktree` — non-empty (`:340`). RMW через `updateCard` сохраняет unknown/optional поля (`...card` в `persistStackWorktree`). Формат v1 не меняется. **ПОДТВЕРЖДЕНО** чтением + фикстурными тестами.

## 4. Границы (scope creep / соседние карточки)
- **C9 не начат:** `cli.ts:1863-1878` по-прежнему отклоняет cancel stack-карточки в `claimed/running/review` (`invalid_transition`), `assertNotCancelled`/safe-boundary в `src/v2` отсутствует. Отдельно замечание: в `team.test.ts` есть тесты с префиксом `C9:` (`:3495–:3686`), но они про recovery/retry/resume/reset/cancelled, **не** про safe-boundary cancel; это не реализация C9.
- **C10 не начат:** `completeExternalTask` отсутствует; stack-ветка `succeeded` не вызывает `commitWorktree`/`mergeBranch`, stack-`accept` нет; ветки commit/merge (`team.ts:1460,1589,1631,1670`) принадлежат session-пути `runTask`. Accept-cleanup не фиктивен — его просто нет (C10).
- **Docs не тронуты:** `git status --short -- README.md SYSTEM_INVARIANTS.md src/v2/README.md` — пусто. Изменены только `src/v2/*` и тесты; untracked `SPEC.md`, `PLAN.md`, `src/v2/stack-card.ts`, `src/__tests__/v2/card-lock.test.ts`, `fixtures/`.
- **PLAN:** статусы `[x]` стоят только у C1–C8; C9/C10 без статуса.
- Новых колонок `board.db` нет; `flow=session`+`stack_run` не появляется.

## 5. Проход G/H (регрессии/качество)
- **Контракты:** `runStackTask` — отдельная функция; `runTask` (session) не переписан; полный прогон зелёный.
- **Скрытое состояние/один writer:** `card.json` пишет только `card-checkpoint`; `Board` его не читает; `persistStackWorktree` идёт через `updateCard` под lock/CAS (C1/C2), с ретраем на `CardConflictError` (`:815-821`).
- **Деградация:** битый/чужой card → `invalid_checkpoint`/`blocked` до worktree (`:1021-1038`); `cardDirHasFiles` → `blocked`+reset-stack; cancelled → `skipped`, resume запрещён.
- **Ошибки/логи:** пустых `catch: pass` в изменённых зонах не выявлено; проглатывания с потерей данных нет (best-effort board-записи комментированы).
- **Отладочный мусор:** не выявлено.
- **Наблюдаемость:** прогресс через `onProgress` (`phase-change`, `discover-start`, warn) присутствует.

## 6. Что не проверено и почему
1. **«Чужой» worktree** (путь вне `.deus/worktrees`, не-git-worktree, несовпадение имени) — логика прочитана, но прямого ассерта в тестах нет. Риск низкий, поведение детерминированно (`false` → новый worktree).
2. **`succeeded` + потерянный worktree → implementing с карточки 1** — код пути (`resumeRestart`, `reset:true`, `restart:true`, `status succeeded→running`) прочитан, отдельного теста нет; live-ветка с живым worktree покрыта.
3. **C9/C10** — не реализованы по плану; проверялись только как границы.
4. **Live/paid** — не запускались (запрещено). Live-CLI `flow=stack|stack_strict` по-прежнему отклоняется (`invalid_input` в cli.ts) — код прочитан; live-smoke — 2c.

## 7. Итог
C8 phase 2b реализована в объёме карточки: same-run resume с `currentCard`, ветка «worktree потерян/чужой/другой attempt → карточка 1 с сохранением approval/PLAN/usage», cross-run reuse старого `stack_run` без второго card/attach с branch/base из durable card и без дублей ledger, lifecycle без `finally`-удаления, D1 (stack +0 / session +1 / reclaim-rework +1), `succeeded`+живой worktree → 0 implement-сессий на существующей внешней границе. Executed: typecheck 0, targeted 259/259, full 1054/1054, `git diff --check` 0. C9/C10 не начаты; docs не тронуты.

Незакрытые наблюдения (не дефекты кода): нет прямых тестов на «чужой worktree» и на `succeeded`+потерянный worktree; метки `C9:` в части recovery-тестов вводят в заблуждение (но C9-функционал отсутствует).

**Defect class: none**
