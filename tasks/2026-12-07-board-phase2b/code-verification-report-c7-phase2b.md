# Code verification — C7 phase 2b (staging-останов снят)

**Вердикт C7: pass**
**Defect class: code** — но дефект **вне C7**: реальная гонка в атрибуции stale-takeover в `src/v2/lock.ts` (C3). Сам C7 карточке и SPEC соответствует.

## Окружение и границы

- Корень: `/mnt/disk-e/vibecoding/Project-Systems/deus`, HEAD `ded3253`, изменения C1–C7 не закоммичены.
- `git status --short`: C7-файлы (`card-stack.ts`, `team.ts`, их тесты), плюс файлы C1–C6 (`card-checkpoint.ts`, `lock.ts`, `stack.ts`, `cli.ts`, тесты); untracked `PLAN.md`, `SPEC.md`, `stack-card.ts`, `card-lock.test.ts`, `fixtures/`.
- Не менялись: `README.md`, `SYSTEM_INVARIANTS.md`, `src/v2/board.ts`. C8 (worktree/currentCard resume) и C11 (retirement) не начаты.
- Paid/live не запускались. Код/тесты/SPEC/PLAN не правились.

## Команды, exit code, числа

| Команда | Exit | Результат |
|---|---|---|
| `node --import tsx --test src/__tests__/v2/card-stack.test.ts src/__tests__/v2/team.test.ts` | 0 | 181 pass / 0 fail |
| `npm run typecheck` | 0 | без ошибок |
| `git diff --check` | 0 | чисто |
| `npm test` (полный) | 0 | **1047 pass / 0 fail** |
| `node --test --test-name-pattern="C7…|normalizes a running implementing…|leaves a blocked staging…" team.test.ts` | 0 | 3/3 pass |
| `card-lock.test.ts` ×10 последовательно | 0 | 6/6 pass в каждом (60/60) |
| `card-lock.test.ts` ×24 параллельно (8 инстансов ×3) | 1 в 1/24 | **воспроизведён fail** в «concurrent stale takeover» |

Сводка успешных probe: `{"rounds":30,"bothWin":0,"oneWin":30,"noneWin":0,"torn":0}`.

## Acceptance C7

1. **`plan_review pass` продолжает implementing в том же прогоне — PASS.**
   `runPlanReview` на `pass` пишет одним `persist` `phase=implementing, status=running, plan`, возвращает `{ advance }`; ранний `return plan_accepted` для implementing удалён (`card-stack.ts:1044-1063`, diff `-return result("plan_accepted", acceptedCard.card); +return { advance: acceptedCard };`). `dispatch` обрабатывает advance и вызывает `runImplementing` (`card-stack.ts:2120-2143`). Тест C7 ловит состояние в момент implementer: `phase=implementing`, `status=running`, доска `running`, `block events=0`; вызовы `["discover","plan","plan-review","implement-card-1"]`.

2. **Auto-approval `questions=[]` → planning и implementing в том же прогоне, без `plan_accepted` — PASS.**
   `finalizeDiscover` для `flow=stack && questions.length===0` делает `approveSpec(..., "auto")` и возвращает `{ advance: approved }` (`card-stack.ts:675-681`, diff `-return result("plan_accepted", approved.card); +return { advance: approved };`). Тест `CardStackResult shape`: свежий `init` (questions=[]) за один `runCardStack` доходит до `succeeded/closing`.

3. **Доска `running`, нет `board.block` из staging; нет `task/blocked` до реальной ошибки — PASS.**
   Удалён `case "plan_accepted"` с `board.block("plan accepted; implementing is stage 2b")` (`team.ts:1049+`). В C7-тесте `stackBlockEvents` = 0 во время implementer. Единственный block после успеха — C10-граница `card succeeded; external submit is stage 2b` (C10 не начат, ожидаемо).

4. **Recovery: running implementing → `blocked` с retry-сообщением, не staging — PASS.**
   `recoverStackTasks`: для running-карточки `markCardBlocked` + `block("the previous run … did not finish the stack card (phase=implementing, attempt N); retry the task to resume it")` (`team.ts:1833-1840`). Старая ветка `plan accepted; implementing is stage 2b` удалена (diff hunk `@@ -1634,10 +1832,4`). Тест «normalizes a running implementing card to blocked retry, not staging»: 0 сессий, card/board `blocked`, reason матчит retry и не матчит `stage 2b`.
   **Валидный `blocked` не трогается:** тест «leaves a blocked staging card alone» — `errors=0`, `blocked=0`, нет второго block-события, `fileHash` карточки не изменился.
   **Session-recovery не изменён:** в diff `team.ts` нет хунков внутри `recoverRunningTasks` (начинается на `team.ts:1628`); `recoverStackTasks` пропускает `flow=session`. Полный suite и «keeps the session path untouched when card-stack is wired» зелёные.

5. **`blocked` реальных gate/verifier/implement-пределов сохранён — PASS.**
   Ветки `blocked` для gate (`gateAttempt`), `cardRework`/`cardPlanRework` (лимит rework), `planRework`/plan-limit, escalation, invalid verdict не удалялись. Targeted 181 pass включает `runCardStack card gates and rework`, plan-limit и plan-review блокировки.

6. **C8/C11 не начаты, staging-union/README намеренно остались — PASS (по границам).**
   `plan_accepted` остался только в union-типе (`card-stack.ts:114`), возвратов `result("plan_accepted")` нет. `stagingCardExtra` и staging-тесты в `team.test.ts` остались (C11). `board.ts` не изменён, `README.md` не изменён. `SYSTEM_INVARIANTS.md` строки 442/450 всё ещё описывают staging как текущую правду — это ожидаемый drift до C11/C12/C16, но он теперь фактически ложен; зафиксировано как остаток.

## Флейк `card-lock` — классификация

**Воспроизводимость:** 10/10 последовательных прогонов файла — зелёные (6/6). При 24 параллельных прогонах — 1 fail: `lets exactly one contender win a concurrent stale takeover`, `AssertionError: false == true` на `card-lock.test.ts:372` (`winners[0]?.tookOverStale === true`). То есть победитель ровно один, но флаг `tookOverStale=false`.

**Причина (подтверждено кодом):** `acquireFileLock` делает stale-takeover через `rename(file → grave)` и затем отдельным шагом `tryCreate(file)`. Между этими шагами файла блокировки нет. Другой contender, чей `rename` получил `ENOENT`, сразу идёт в `tryCreate` и может создать новую блокировку раньше «вора». Он получает лок с `tookOverStale=false`; вор видит живого владельца и получает `busy`.

**Классификация: реальная гонка, но не нарушение взаимного исключения.** Победитель всегда один (`bothWin=0`, `torn=0`), карточка не повреждается. Затронута только атрибуция `tookOverStale`; для card-lock этот флаг вообще игнорируется (`withCardLock` его не читает). Для project-lock последствия смягчены: `onTakeover` всё равно пишет `crashed-run.json`, а `readCrashMarker` запускает recovery. Это не test flake в смысле «код корректен»: тест корректно фиксирует разрыв протокола (stealer не гарантированно получает лок), просто severity низкая.

**Влияние на C3:** центральные инварианты C3 (`bothWin=0`, `oneWin=1`, `torn=0`, ровно одна мутация) **не нарушены** — 30-раундовый probe стабильно зелёный. Ломается только под-сценарий «конкурентный takeover → ровно один победитель **и** `tookOverStale=true`». C3 остаётся валидным по безопасности, но его assertion на атрибуцию недетерминирован. Это латентный дефект C3/`lock.ts`, не C7; C7 файл `lock.ts` не трогал.

## Проходы F/G/H

- **F (соответствие плану):** C7 реализован полностью: pass→implementing, auto-approval→advance, удалён staging block, recovery заменён, тесты добавлены. Расхождений с C7 нет.
- **G (регрессии):** `flow=session` не затронут (отдельный путь, тест зелёный); контракт `CardStackResult` сохранён; `plan_accepted` остался только в типе; board остаётся единственным писателем `board.db`, card-checkpoint — `card.json`; скрытого состояния не добавлено. Деградация: ошибки implementing теперь дают честный `blocked`, не staging.
- **H (качество):** `plan_accepted` — мёртвый union-член (намеренно до C11); stale-комментарий `team.ts:1705` («awaiting_spec, staging, or a human retry») и `SYSTEM_INVARIANTS.md` — doc drift, запланированный на C11/C12/C16. Отладочного мусора и `console.log` в C7-коде нет.

## Не проверено / ограничения

- Полный внешний путь commit/merge/accept не проверялся: C10 не начат (ожидаемо).
- Не проверялись live-CLI `flow=stack`, paid-сессии, `--max-cost` (2c).
- C8 (resume с `currentCard`/потерянным worktree) и C11 (retirement) не проверялись — не начаты.
- Причину единичного падения в исходном прогоне исполнителя восстановить не удалось (лог не передан); воспроизведено независимо под CPU-нагрузкой.
- Полный `npm test` запускался один раз и прошёл; повторные полные прогоны не делались (вместо этого — целевой параллельный стресс `card-lock`).

## Рекомендации

1. C7 можно считать verified: acceptance выполнен, все требования подтверждены исполненными командами.
2. Завести отдельную карточку (или расширить C3) на атомарность stale-takeover: после успешного `rename` stealer должен получить лок, не уступая окно другому contender'у (например, создавать новую блокировку до удаления grave или использовать link/rename-композицию). Это устранит редкий fail `tookOverStale` и сделает C3-тест детерминированным. До этого не ослаблять тест.
3. C11/C12/C16: обновить `SYSTEM_INVARIANTS.md` и комментарий `team.ts:1705`, удалить `plan_accepted` из union и staging-тесты.
