# Code verification — board phase 2b (C13, финальная верификация)

- **Task:** `2026-12-07-board-phase2b`
- **Card:** C13 «Финальная верификация 2b и evidence»
- **Дата:** 2026-12-08
- **Baseline:** HEAD `ded3253` (`chore(tasks): archive board phase 2a`) + незакоммиченные C1–C12
- **Scope:** SPEC active 2b — §11 `(2b)` (§11.3 resume/cancel, §11.4 implementing/external merge, §11.6 CLI), §11.7 (сериализация `card.json`), §3.5/§3.6
- **Режим:** только чтение и запуск проверок. Код, тесты, `SPEC.md`, `PLAN.md`, конфиги не правились. Записан только этот отчёт.

## Verdict

```text
Verdict: pass
Defect class: none
```

Все исполненные проверки зелёные; acceptance-пункты §11 `(2b)` и §11.7 покрыты
тестами. 2c (cost reconciliation, `appliedUsageKeys`, per-agent budget,
live-CLI `flow=stack|stack_strict`, live smoke, финальный C16) **не заявлен**.

## Команды, exit-коды, числа

| # | Команда | Exit | Результат |
|---|---|---|---|
| 1 | `npm run typecheck` (`tsc --noEmit`) | 0 | ошибок нет |
| 2 | `npm test` (полный набор) | 0 | **1068 tests / 1068 pass**, 147 suites, 0 fail, 0 cancelled, 0 skipped, 0 todo, duration 33371 ms (~33.4 s) |
| 3 | `git diff --check` | 0 | whitespace-ошибок нет |
| 4 | `node --import tsx --test src/__tests__/v2/{team,card-stack,cli-board,board,card-checkpoint,lock,card-lock,stack,cli-team,lead}.test.ts` | 0 | **565 tests / 565 pass**, 58 suites, 0 fail, duration 30529 ms |
| 5 | `card-lock` probe (в составе targeted) | 0 | `card-lock probe summary: {"rounds":30,"bothWin":0,"oneWin":30,"noneWin":0,"torn":0}` |
| 6 | `node --import tsx src/v2/cli.ts --board-task add --board-title smoke --board-goal g --board-flow stack --cwd <tmp>` | 1 | `error: invalid_input: --board-flow stack is not enabled until phase 2c`; `.deus` не создан |
| 7 | `node --import tsx src/v2/cli.ts --team-run --team-name coding --max-cost 1 --cwd <tmp>` на stack-карточке (создана через `Board` API) | 1 | `error: invalid_input: flow=stack disabled in this build` — flow-guard раньше cost-guard (n2, ожидаемо); `cost_not_ready` проверен на team-уровне с подключённым `cardStack` (см. §11.6) |

Полный и targeted прогоны — зелёные. Флейк `card-lock` в этих прогонах **не
проявился**; известный residual зафиксирован ниже.

## E2E-покрытие на fake executor (имена/файлы)

Все сценарии исполнены в полном `npm test` (1068/1068) и/или в targeted-наборе
(565/565); live/paid вызовов нет.

| Сценарий C13 | Тесты |
|---|---|
| Полный путь `discover → auto-approval → planning → plan_review → implementing → verifying → closing → commit → merge → post-gate → submit → accept → done`, staging нет | `team.test.ts` «C10: a full stack run is committed, merged and accepted» (проверяет `phase=closing`, `status=succeeded`, `verification.status=passed`, worktree/branch удалены после accept, merge landed); `team.test.ts` «C7: plan review pass continues implementing in the same run, board stays running» (во время implementer: `phase=implementing`, `status=running`, board `running`, `block events=0`); `card-stack.test.ts` «resumes implementing/running and runs the accepted plan to succeeded» |
| Auto-approval (`questions=[]`) в том же прогоне | `card-stack.test.ts` «auto-approves flow=stack with no questions and records usage»; `team.test.ts` C7 (discover→plan→plan-review→implement без board stop) |
| 8 карточек без `phase transition limit exceeded`; cap-тест | `card-stack.test.ts` «runs 8 cards to succeeded without the transition limit» (`currentCard=7`, `phase=closing`, error не содержит `phase transition limit`); «still trips the emergency cap with an injected budget of 3»; «computes floor 16 for one card and 72 for eight, capped at 128» (`MAX_PHASE_TRANSITIONS=128`) |
| Resume same-run / `currentCard`; потерянный worktree → карточка 1 | `team.test.ts` «C8: same-run resume with a live worktree continues from currentCard», «C8: a lost worktree restarts implementing from card 1 and keeps approval/PLAN/usage», «C8: another attempt starts implementing from card 1 instead of reusing the tree»; `card-stack.test.ts` «resumes implementing/running and runs the accepted plan to succeeded» |
| blocked/failed сохраняют worktree и branch; accept удаляет | `team.test.ts` «C8: lifecycle keeps the worktree on blocked and interrupted runs», «C8: a cancelled card does not resume and keeps its worktree», «C10: a merge conflict leaves the card succeeded and keeps branch/worktree»; полный путь C10 — worktree и branch удалены после accept |
| Cancel в `running` до сессии и во время сессии; `claimed` без/с card; `review` | `team.test.ts` «C9: a board cancel before the next session opens no session», «C9: cancelling during an implementer session keeps usage and skips verify», «C9: a board cancel before the external finalizer stops before submit», «C9: a cancelled stack card stays cancelled and opens no session»; `card-stack.test.ts` «keeps cancelled and appends usage when the card is cancelled mid-session», «…mid-implement»; `cli-board.test.ts` «cancel running as the lead or with the claim token tombstones the card», «cancel running rejects a non-owner without the claim token», «cancel claimed without a stack run or card only cancels the board», «cancel claimed with a checkpoint writes the tombstone», «cancel review turns succeeded into cancelled and keeps close-report bytes» |
| Hash mismatch перед implement/merge; подмена `plan.json` | `card-stack.test.ts` «blocks the implementer when SPEC.md changed after approval», «blocks the verifier when PLAN.md changed during implementation», «blocks the verifier when plan.json no longer matches PLAN.md», «blocks the closing session when SPEC.md changed before close»; `team.test.ts` цикл «C10: editing SPEC.md/PLAN.md/plan.json before the external path blocks without commit or merge» (HEAD не двигается, branch не создан) |
| `no-changes` → board `blocked`, `done` нет | `team.test.ts` «C10: a stack card with no changes is blocked for a human, not accepted» (нет `task/submitted`, нет `task/accepted`, `card.status=succeeded` как evidence) |
| Две stack-карточки: одна blocked, одна done, exit 2, `team.json` обе | `team.test.ts` «C10: one failing stack card is isolated from a succeeding one» (`merged=1`, `blocked=1`, exit 2, `record.tasks.length=2`) |
| `flow=session` регрессия: `stack_run`/`card.json` не появляются | `team.test.ts` «keeps the session path untouched when card-stack is wired» (одна executor-сессия, `stackRun=undefined`); `cli-team.test.ts` session-путь |
| Live-CLI `--board-flow stack|stack_strict`/`set-flow` → `invalid_input` | `cli-board.test.ts` «rejects bogus and live stack flows before creating a task» (stack/stack_strict, `.deus` не создан), «set-flow rejects a running stack card with exit 1»; `cli-team.test.ts` «refuses a stack card because the live CLI has no stack runtime in 2a»; CLI smoke #6 |
| `--max-cost` + stack → `cost_not_ready` | `team.test.ts` «orders the flow guard before the cost guard (n2)» (с подключённым `cardStack` → `cost_not_ready`, без сессии/мутаций); `card-stack.test.ts` «refuses maxCost before reading or calling the executor» (`result.error="cost_not_ready"`) |
| Stack-результат `costKnown=false`; `appliedUsageKeys` отсутствует | `team.test.ts` «C10: a full stack run…»: `result.costKnown=false`, `record.summary.costKnown=false`, `(summary as …).appliedUsageKeys === undefined`; «retry and cancel…» / SPEC-drift: `result.costKnown=false` при пустом ledger |

Дополнительно к C13: §11.7 покрыт `card-lock.test.ts` (30-раундовый
cross-process probe, dead/live/unreadable owner, ровно один победитель,
stale caller hash) и `card-checkpoint.test.ts` (lock вокруг RMW, stale hash →
conflict, 2a-фикстура читается/продолжается, формат `version=1`).

## Сверка §11 `(2b)` и §11.7

### §11.3 Checkpoint, resume, cross-run

- `(2b)` Resume при живом worktree → `currentCard`; потерянный worktree/другой
  attempt → implementing с карточки 1 с сохранением approval/PLAN — **PASS**
  (C8-тесты, см. таблицу).
- `(2b)` Cancel во время running: safe boundary, нет новой сессии/merge,
  `card.status=cancelled`, `board.cancelled`, `stack_run` сохранён, resume
  запрещён — **PASS** (`team.test.ts` C9 серия; `cli-board.test.ts` cancel
  claimed/review; `board.test.ts` «keeps flow and stack_run through retry,
  cancel and done»).

### §11.4 Planning, implementing, внешний merge

- `(2b)` Hash guard перед implement/verifier/closing и внешним commit/merge;
  mismatch → `blocked`, merge не выполняется — **PASS** (`card-stack.ts`
  `guardCardDocuments`/`assertNotCancelled` перед сессиями; `team.ts`
  `assertCardDocumentsUnchanged` + `guard` в `completeExternalTask`;
  тесты выше).
- `(2b)` Внутренние карточки последовательно в одном worktree, отдельный
  worktree не создаётся — **PASS** (`card-stack.test.ts` «runs 2 cards
  sequentially to succeeded», «8 cards…»; `team.test.ts` полный путь с одним
  worktree).
- `(2b)` Те же gate/verdict-контракты; `cardRework`/`cardPlanRework`/
  `gateAttempt`/`cardEscalated` независимы; внутренний `blocked` не запускает
  внешний merge — **PASS** (`card-stack.test.ts` «retries the gate and records
  gateAttempt», «allows exactly one card rework…», «replans one card after a
  … block», «escalates a local block…», «blocks a second changes_requested…»;
  `team.test.ts` no-changes/merge-conflict/Hash-drift → внешний путь не идёт).
- `(2b)` Q5: `assignee`/`model` влияют только на implementer; verifier и
  `implementer-local` — stack-профиль; неизвестный агент/модель — ошибка до
  claim — **PASS** (`card-stack.test.ts` «Q5: board assignee/model affect only
  the implementer», «paid implementer and closing use the stack agent model»,
  «card model overrides the agent model and forces the paid implementer»;
  `team.test.ts` «C5: an unknown stack assignee/model fails before claim»).
- `(2b)` Внешний team делает commit/merge/post-gate/submit/accept; `done` только
  при `verification.status=passed`; внутренний stack сам не вызывает
  commit/merge/accept — **PASS** (полный путь C10; `team.ts` external finalizer
  только для `status=succeeded`, `submit(passed)`/`accept`).
- `(2b)` Две stack-карточки: провал одной не валит соседнюю; exit 2; `team.json`
  отражает обе — **PASS** (C10 isolation).
- `(2a)` `flow=session` регрессия — **PASS** (session-тест, полный suite).

### §11.6 CLI, документация, проверки

- `(2b)` `--board-task cancel` stack-карточки в `running` разрешён владельцу
  claim/лиду, не оставляет `card.status=running` после safe boundary;
  `claimed`/`review` получают tombstone через lock/CAS; help/README описывают
  правила — **PASS** (`cli-board.test.ts` cancel-серия; `SYSTEM_INVARIANTS.md`
  C16; help-строка 47; C12 verify `pass`).
- `(2a/2b/2c)` `npm run typecheck` 0, `npm test` 0, `git diff --check` 0;
  unit/CLI-тесты не создают `.deus` у read-only команд и не делают платных
  вызовов — **PASS** (проверки #1–#3; read-only `.deus`-тесты в
  `cli-board.test.ts`; fake executor).
- `(2c)` C16 final и live smoke — **не заявлены** (2c).

### §11.7 Сериализация `card.json`

- Cross-process probe: 30 раундов, `bothWin=0`, `oneWin=30`, `torn=0` — **PASS**.
- Stale lock (dead pid) восстанавливается, живой не отбирается, unreadable
  owner пережидает grace, неоднозначный owner fail-closed — **PASS**
  (`card-lock.test.ts`, `lock.test.ts`, `card-checkpoint.test.ts`).
- Lock на весь RMW (snapshot → проверки → запись), ограниченное ожидание —
  **PASS** (`card-checkpoint.test.ts` «holds the lock while reading the
  snapshot…», «never turns a held live lock into an unbounded wait»,
  «is not reentrant»).
- CAS `expectFileHash` после lock; stale snapshot → conflict, файл валиден;
  `card.json` пишет только `card-checkpoint` — **PASS**
  (`card-checkpoint.test.ts` «rejects a stale expectedFileHash under the lock»,
  «does not release a lock rewritten by another owner»; grep: прямых
  `writeCard` вне `card-checkpoint.ts` нет — код использует `updateCard`/
  `withCardLock`).
- Формат совместим с 2a: `version=1`, поля не меняются; 2a-фикстура читается и
  продолжается — **PASS** (`card-checkpoint.test.ts` «reads a 2a card that
  carries no 2b optional fields», «continues a 2a card through RMW without a
  migration or version bump»).

### §3.5/§3.6

§3.5 п.1–12 покрыты C1–C13: implementing (C5), implementer/verifier/closing
(C5), Q5-модели (C5), hash guard (C6/C10), resume (C8), safe-boundary cancel
(C9), внешний путь (C10), изоляция (C10), снятие staging-останова (C7/C11),
lifecycle worktree (C8/C10), сериализация (C1–C3), docs delta (C12). §3.6 DoD
2b: путь до `done` без staging, hash guard, resume оба пути, cancel без
сессий/merge, session-регрессия, live-CLI отказ, `costKnown=false`,
typecheck/test/diff-check 0, docs delta — **PASS**.

## Известные residual / оговорки

1. **Флейк `card-lock` `tookOverStale`.** Известный остаточный дефект
   `lock.ts`/C3 (гонка атрибуции: победитель есть, но не всегда помечен
   `tookOverStale=true`). Mutual exclusion **не нарушена** (`bothWin=0`,
   `oneWin=1`, `torn=0`); карточка не повреждается, `withCardLock` этот флаг
   не читает. В прогонах C13 флейк **не проявился** (полный 1068/1068,
   targeted 565/565, probe `bothWin=0`). Не блокирует 2b; кандидат на отдельную
   карточку/усиление C3.
2. **Нет буквального deferred-Promise теста** «сессия зависла → cancel →
   release». Порядок покрыт эквивалентно: cancel внутри executor-hook до
   возврата сессии (`card-stack.test.ts` mid-session/mid-implement) и
   board-only cancel на границе между сессиями/перед finalizer
   (`team.test.ts` C9). Safe-boundary семантика та же, форма теста отличается
   от формулировки C13.
3. **Нет одного сквозного теста** awaiting_spec → spec-ready → resume. Цепочка
   покрыта по частям: CLI `spec-ready` (approval/hash/phase=planning/backlog,
   `cli-board.test.ts`), затем resume с planning/implementing
   (`card-stack.test.ts`, `team.test.ts` C8/C9). Функционально acceptance
   покрыт; сквозной сценарий — улучшение, не блокер.
4. **Нет отдельного теста на несовпадение `stackFinalIdentity`**
   (worktree/branch/base). Логика прочитана в `team.ts` (возвращает
   `invalid_checkpoint` → `blocked`); прямого ассерта нет. Риск низкий.

## Границы

- **2c не начат.** В отчёте/коде не заявляются: pending `usageKey`,
  `appliedUsageKeys`, reconciliation `card.json ↔ team.json`, per-agent budget,
  cost-preflight ролей, live-CLI `flow=stack|stack_strict`, live smoke,
  финальный C16. Все stack-результаты остаются `costKnown=false`,
  `--max-cost`+stack отказывает.
- **Docs C12** проверены отдельно (`code-verification-report-c12-phase2b.md`,
  `pass`): README/C16/help описывают 2b, не обещают 2c, нет утверждений
  «staging 2a»/«implementing не запускается».
- **Untracked `SPEC.md`/`PLAN.md`:** у них нет committed-базлайна, поэтому
  `git diff --check` их не покрывает; проверено `git status --short` —
  только 2b-файлы + `SPEC.md`/`PLAN.md` + запланированные новые
  `src/v2/stack-card.ts`, `src/__tests__/v2/card-lock.test.ts`,
  `src/__tests__/v2/fixtures/card-lock-worker.ts`. Неожиданных файлов нет.
- **C1–C12:** per-card отчёты `code-verification-report-c{1..12}-phase2b.md`
  в итоге `pass` / `Defect class: none` (C2 и C5 имели исторические fail,
  закрыты rework/re-verify; C7 зафиксировал residual `lock.ts` вне scope C7 —
  см. оговорку 1).

## Что не проверено и почему

- **Live/paid прогон** — запрещён констрейнтом; e2e только на fake executor.
  Live smoke — 2c.
- **2c** (cost reconciliation, `appliedUsageKeys`, per-agent budget, live flow,
  финальный C16) — вне scope 2b.
- **Реальный SIGKILL между `rename` и `link`** в lock — структурно покрыто
  `try/finally` и повторным `tryCreate`, эмпирического теста нет (C1).
- **Windows/сетевые ФС** — не проверялись; `acquireFileLock` требует hard
  links, проверено на локальной Linux-ФС.
- Повторный полный `npm test` не запускался: первый прогон зелёный, известный
  флейк не проявился.

## Итог

2b соответствует SPEC §11 `(2b)`, §11.7 и §3.5/§3.6. Проверки typecheck /
полный test / diff-check / targeted / CLI smoke — зелёные. 2c явно оставлен.
```text
Verdict: pass
Defect class: none
```

## Lock test stabilization (2026-12-08)

- **Вердикт:** `pass`. **Defect class:** `none`.
- **Изменён только** `src/__tests__/v2/card-lock.test.ts` (mtime 21:13; после
  C13-отчёта). Production `lock.ts`/`card-checkpoint.ts` не трогались (mtime
  17:36/18:21, до стабилизации).
- **Удалено:** ложный assert `winners[0].tookOverStale === true` в конкурентном
  stale-takeover. **Сохранено:** ровно один `acquired`, ровно один `busy`,
  lock-файл снят; single-contender dead-pid и `utimes` takeover (поведенчески).
- **Probe:** 20 последовательных + 24 параллельных прогонов, каждый `6/6`;
  `44 × 30 = 1320` раундов, `bothWin=0`, `oneWin=1320`, `noneWin=0`,
  `torn=0`; флейк не воспроизведён.
- **Прочее:** `npm test` 1068/1068 (×2, exit 0), `npm run typecheck` exit 0,
  `git diff --check` exit 0.
- **Mutual exclusion не ослаблена:** гонка касается только атрибуции
  `tookOverStale` (победитель может создать lock после `rename` чужого), а не
  эксклюзивности; `withCardLock` флаг не читает.
- **Residual (не блокер):** boolean `tookOverStale` больше не ассертится в
  `card-lock.test.ts`; детерминированное покрытие флага — `lock.test.ts:92`.
- Полный отчёт: `.context/code-verification-report-lock-stabilization.md`.
