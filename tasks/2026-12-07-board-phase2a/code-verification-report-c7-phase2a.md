# Code verification — C7 phase 2a (`card-stack`: planning и plan_review)

> Дата: 2026-12-07
> Baseline: HEAD `9e1a07c` + C1–C7 (C8–C12 не начаты)
> SPEC: `SPEC.md` (`Status: confirmed`, §5 S2/S3, §7.2, §8.3, §11.2, §11.4 (2a))
> PLAN: `PLAN.md` (`Status: accepted — phase 2a`), карточка C7 (стр. 936–1033)
> Проверяющий: независимый verifier. Код, тесты, `SPEC.md`, `PLAN.md`,
> конфиги не изменялись; отчёт пишется только в `.context/`.

## Вердикт

**pass** — карточка C7 реализована в объёме своего контракта: planner/reviewer,
plan-limit и reviewer rework, двойной hash guard, adoption plan-файлов,
staging `implementing/blocked`, ledger usage. Подтверждено executed-командами и
тремя независимыми fake-executor smoke.

```text
Defect class: none
```

Блокирующих дефектов нет. Ниже — non-blocking замечания (в т.ч. одно для C8).

## Команды и evidence

Все команды запускались из `/mnt/disk-e/vibecoding/Project-Systems/deus`.

| # | Команда | Exit | Числа / хвост |
|---|---|---|---|
| 1 | `npm run typecheck` | 0 | `tsc --noEmit`, вывода нет |
| 2 | `node --import tsx --test src/__tests__/v2/card-stack.test.ts src/__tests__/v2/card-checkpoint.test.ts` | 0 | `tests 82`, `pass 82`, `fail 0`, `duration_ms 230` |
| 3 | `npm test` | 0 | `tests 948`, `pass 948`, `fail 0`, `duration_ms 27911` (весь V1+V2 набор) |
| 4 | `git diff --check` | 0 | вывода нет |
| 5 | `grep -rn "runCardStack" src --include=*.ts` | — | определение `src/v2/card-stack.ts:976`; других production-вызовов нет |
| 6 | smoke fake executor `/tmp/opencode/c7-smoke.mts` | 0 | `SMOKE OK`, 8 групп сценариев (см. ниже) |
| 7 | determinism `/tmp/opencode/c7-determinism.mts` | 0 | `DETERMINISM OK`, два независимых прогона дали побайтово равные `PLAN.md`/`plan.json`, `planHash=5253dbb…30db2b` |
| 8 | durable feedback `/tmp/opencode/c7-feedback.mts` | 0 | `FEEDBACK DURABILITY OK`, feedback пережил crash, resume передал его в planner; финал `phase=implementing`, `planRework=1` |
| 9 | `grep -n "plan_review\|plan.hash\|PlanCardLimitError\|buildStackReviewerPrompt" src/v2/card-stack.ts` | 0 | точки hash guard, `PlanCardLimitError`, reviewer prompt на месте |
| 10 | `grep -n "console\.\|debugger\|TODO\|FIXME" src/v2/card-stack.ts src/v2/card-checkpoint.ts src/v2/stack-plan.ts` | 1 (нет совпадений) | отладочного мусора нет |

Счётчик тестов согласуется с историей: в C6 полный набор был 933, сейчас 948,
ровно +15 — все 15 добавленных `it` относятся к planning/plan_review (7 + 8);
ни один C6-тест не удалён (в `card-stack.test.ts` 41 `it`: 26 C6 + 15 C7;
`card-checkpoint.test.ts` — 41).

## Smoke (fake executor, реальные файлы в `/tmp`)

| Сценарий | Наблюдение (executed) |
|---|---|
| planning 1 карточка → pass | `plan_accepted`; card `phase=implementing`, `status=blocked`; `plan.hash === sha256(PLAN.md bytes)`; calls `plan,plan-review` |
| `changes_requested` один раз → pass | `planRework=1`, `planLimitRework=false`, calls `plan,review,plan,review` |
| `changes_requested` второй раз | `blocked`, `planRework=1`, `planLimitRework=false` (лимит reviewer не тронут) |
| 9 карточек дважды | `blocked` `/plan rework limit reached/`, `planLimitRework=true`, `planRework=0`, planner вызван 2 раза, `PLAN.md` нет |
| 9 → 8 карточек | один limit-rework, затем `plan_accepted`; `planLimitRework=true` |
| SPEC изменён после approval | `blocked` `/changed after approval/`, executor calls 0; после возврата байтов — `plan_accepted`, calls `plan,plan-review` |
| PLAN изменён до review | `blocked`, reviewer calls 0 |
| `plan.json` не соответствует `PLAN.md` | `blocked` `/does not match/`, сессий 0 |
| adoption валидных plan-файлов | planner пропущен, calls `plan-review`, `card.plan.hash` = hash файлов |
| повтор после pass / `status=running` | сессий 0, `running` нормализуется в `blocked` |
| usage | `[[planner,planning,1,<run>/<task>/1], [reviewer,plan_review,1,<run>/<task>/2]]` |

## Acceptance C7 (по карточке и SPEC §11.4 (2a))

1. **1–8 карточек — pass.** Тесты «accepts a 1..8 card plan and writes
   deterministic PLAN files», «accepts the full eight-card ceiling»; smoke 1/2/3
   и 8 карточек. `PLAN.md` рендерится без timestamp/model; `plan.json` пишется
   через `serializeStackPlan`.
2. **PLAN/plan.json детерминированы, hash точен.** `renderStackPlanMarkdown`
   (stack-plan.ts) без времени и hash; два прогона с одинаковым ответом дали
   идентичные байты обоих файлов и одинаковый `plan.hash`; `plan.json` равен
   `serializeStackPlan(validateStackPlan(...))`. Hash считается по точным
   байтам `PLAN.md` (`card-stack.ts:342-348`).
3. **9+ — один plan-limit rework, второй blocked, `planRework` не потрачен.**
   Тест «allows one plan-limit rework, then blocks without spending planRework»;
   smoke: 2 вызова planner, `planLimitRework=true`, `planRework=0`, `PLAN.md`
   нет. Повторный лимит после одного rework блокирует (`card-stack.ts:731-747`).
4. **Invalid plan — blocked без следующих сессий.** Тест «blocks an invalid
   planner response without starting review»: calls `["plan"]`, `PLAN.md` нет,
   card `status=blocked`, usage записан.
5. **`changes_requested` — один rework, второй blocked; `planLimitRework` не
   изменён.** Тесты «runs one rework…» и «blocks a second changes_requested and
   keeps planLimitRework untouched»; smoke подтверждает оба. Rework очищает
   `plan` ref и пишет feedback (`card-stack.ts:910-919`).
6. **SPEC изменён после approval — blocked до planner.** Тест «blocks an edited
   SPEC before planning and resumes after restore» + smoke: результат blocked,
   сессий 0; после восстановления байтов resume запускает planner/reviewer.
   Guard: `readApprovedSpec` сравнивает `card.spec.hash === card.approval.hash
   === sha256(SPEC.md)` (`card-stack.ts:259-280`).
7. **PLAN изменён до review — blocked до reviewer.** Тест «blocks an edited PLAN
   before review without a reviewer session» + smoke: calls 0; `plan.json`
   mismatch — отдельный тест и smoke: `/does not match/`, calls 0.
8. **PLAN изменён во время review — blocked, verdict не принят.** Тесты «rejects
   a verdict when PLAN.md changed during review» и «…SPEC.md changed during
   review»: повторное чтение SPEC/PLAN после сессии, при mismatch `status=blocked`
   и `plan-review-attempt-N.md` не пишется, verdict в card не попадает
   (`card-stack.ts:848-872`).
9. **Adoption plan-файлов без сессии.** Тест «adopts valid plan files from the
   files-to-card window without a planner session» + smoke: planner пропущен,
   review продолжается, `plan.hash` принят из файлов. Частичная пара
   `PLAN.md`/`plan.json` — fail-closed тест «blocks when only one of … exists».
10. **Pass — одной карточкой-записью `implementing/blocked`, повтор без сессий,
    `running` нормализуется.** Тест «accepts one card write to implementing/
    blocked and stays terminal on rerun»; smoke: второй вызов не создаёт
    сессий, принудительный `status=running` нормализуется в `blocked`
    (`card-stack.ts:874-884`, `922-941`).
11. **Restore→resume и crash-adoption.** Restore→resume — тест и smoke (новая
    paid-сессия только после восстановления байтов). Crash-adoption —
    adoption discover-артефакта/SPEC (C6-тесты, зелёные) и adoption plan-файлов.
    Дополнительно: crash после `changes_requested` до повторного planner
    (`/tmp/opencode/c7-feedback.mts`): `planFeedback` durability сохранилась,
    resume передал findings в prompt, повторный review pass → `implementing`.
12. **Usage planner/reviewer с phase/attempt.** Тест «accepts a 1..8 card plan
    and writes deterministic PLAN files» (роли/phase/attempt) и smoke; записи
    `complete`, `usageKey` derive-ится из позиции ledger, unknown cost остаётся
    unknown (C6-тест).

Дополнительно проверено по коду и smoke: `PLAN.md`/`plan.json`/артефакты
пишутся только в `options.cardDir` (путь принудительно равен
`.deus/runs/<stackRun>/<taskId>`), в корень проекта/worktree ничего не
попадает; `runCardStack` не импортирует `Board` (только `import type
{ TaskFlow }`), board-файлы не создаются.

## Границы и регрессии

- **C8+ не начаты.** `runCardStack` не вызывается из production-кода
  (`team.ts` не изменён, в `git status` его нет); C8–C12 не имеют `Status:
  [x]`; в `board.ts`/`cli.ts`/`store.ts` нет planning/plan_review-полей C7.
- **C6 не сломан.** Все C6-сценарии (discover, auto/human approval, pause,
  adoption, normalization, cancelled, usage) присутствуют и проходят;
  ожидания трёх «полных» C6-тестов обновлены под сквозную цепочку
  discover→planning→review, что соответствует SPEC S2 (planning в том же
  прогоне), а не ослабляет проверки.
- **Phase 1 не сломана.** `npm test` — 948/948, включая V1.
- **Поверхность зависимостей.** Новых зависимостей нет; используются
  существующие `stack-plan.ts`, `verdict.ts`, `roles.ts`, `pricing.ts`.
  External I/O только файловый в cardDir; при недоступности файлов — fail-closed
  (`blocked`/`failed`), без «пустого checkpoint».
- **Контракты C3.** `card.json` пишет только `card-checkpoint`; C7 вызывает
  `writeCard` с CAS. `planFeedback` сохраняется через unknown-key preservation и
  не ломает валидацию.

## Замечания (non-blocking)

1. **[Minor] Устаревший doc-комментарий модуля.** `src/v2/card-stack.ts:38-43`
   всё ещё говорит «it never starts a planning session (that is phase 2a C7)» —
   после C7 это неверно. На поведение не влияет, но вводит в заблуждение C8/C9.
2. **[Info] `planFeedback` — durable extra-поле вне §7.2.** Поле не описано в
   `SPEC.md` §7.2 и не входит в `KNOWN_KEYS`; оно сохраняется как extra и
   читается без проверки типа. Для C7 это необходимо (durable rework) и
   работает; стоит задокументировать в C11/`SYSTEM_INVARIANTS.md` и, для
   паритета с корневым `stack.ts:383`, валидировать его при `planRework===1`.
   Практический риск ограничен ручной правкой/corruption: при потерянном
   feedback adoption может принять старые plan-файлы.
3. **[Info — для C8] Pre-session guard не переводит card в `blocked`.**
   При mismatch SPEC/PLAN до сессии возвращается результат `blocked`, но
   `card.status` остаётся прежним (`running`), записи в checkpoint нет
   (`card-stack.ts:672-673, 799-802`). C8-контракт ждёт «card status обновлён,
   `board.block`»; если C8 заблокирует доску, не обновив card, получится
   пара board `blocked` + card `running`, не описанная в матрице SPEC §6.2.
   Это граница C8, не дефект C7 (C6 использовал тот же паттерн), но её нужно
   закрыть в C8/C9.
4. **[Info] Plan-limit rework gated by `planRework===0`.** Совпадает с текстом
   карточки и с корневым `stack.ts:1843`. Следствие: если reviewer уже потратил
   rework, а повторный план снова даёт 9+ карточек, карточка блокируется, не
   используя формально неиспользованный limit-rework. В простом сценарии
   «9+ → один limit-rework, второй blocked» SPEC §11.4 выполняется; при
   строгом чтении «`planRework` независим» — вопрос к C12, не к C7.

## Что не проверено и почему

- **Board/C8/C9-интеграция** (recovery, `board.block`, `Board.recoverStack`,
  cross-run, missing-card): карточки C8/C9 не начаты; проверять нечего.
- **Implementing/verifying/closing, внешний commit/merge, hash guard перед
  merge** — 2b, вне scope C7.
- **Cost reconciliation `card.json` ↔ `team.json`, pending usage, `appliedUsageKeys`,
  per-agent budget** — 2c; в C7 проверена только запись complete-usage.
- **Live paid-прогоны** не запускались по условию задачи; fake executor.
- **Crash в окне между `plan.json` и `PLAN.md`** приводит к fail-closed
  `blocked` (тест частичной пары) — поведение соответствует деградации
  «mismatch → blocked/reset», но фактический SIGKILL в этом окне не
  симулировался.
- **Документация C16/`SYSTEM_INVARIANTS.md`** — C11/2c, отдельная карточка;
  по этой причине доки не правились.

## Итог по проходам

- **F (соответствие плану):** все пункты «Что?»/«Как?» C7 реализованы; лишнего
  кода вне C7 в `card-stack.ts` нет; `stack-plan.ts` не менялся.
- **G (регрессии):** C6-тесты и phase-1 набор зелёные; production-вызовов нет;
  контракт C3 (единственный writer, CAS, unknown-key preservation) соблюдён.
- **H (качество):** отладочного мусора нет; ошибки не глотаются; все падения
  ведут к `blocked`/`failed`/`interrupted` без новой сессии; файловые эффекты
  ограничены cardDir; наблюдаемость через `onProgress` и артефакты попыток.
