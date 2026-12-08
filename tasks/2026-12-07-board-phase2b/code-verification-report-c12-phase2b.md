# Code verification — C12 (docs delta 2b)

- Task: `2026-12-07-board-phase2b`
- Card: C12 «Документация и инварианты 2b»
- HEAD: `ded3253` (`chore(tasks): archive board phase 2a`) + C1–C12 в рабочем дереве (не закоммичено)
- Date: 2026-12-08
- Scope: только чтение. Код, доки, `SPEC.md`, `PLAN.md`, конфиги не правил. Отчёт — единственный записанный файл.

## Verdict

```text
Verdict: pass
Defect class: none
```

README (`src/v2/README.md`), `SYSTEM_INVARIANTS.md` C16 и CLI help `--board-task cancel`
описывают фактический 2b, не обещают 2c, не содержат stale-формулировок
«staging 2a»/«implementing не запускается». Все проверки зелёные.

## Команды, exit-коды, числа

| # | Команда | Exit | Результат |
|---|---|---|---|
| 1 | `grep -rn "staging 2a\|plan accepted; implementing is stage 2b\|implementing не запускается" src/v2/README.md SYSTEM_INVARIANTS.md README.md` | 1 | 0 совпадений (ожидаемо пусто) |
| 2 | `grep -n "2a\|staging\|stage 2b\|implementing is" src/v2/card-stack.ts` | 0 | единственное — строка 1077, легитимный комментарий «implementing is the next phase, not a terminal result» |
| 3 | `grep -rn "staging" README.md SYSTEM_INVARIANTS.md src/v2/README.md` | 0 | единственное — `SYSTEM_INVARIANTS.md:451` «a staging stop … would break the phase contract» (объяснение, зачем останов убран) |
| 4 | `grep -rn "implementing не запускается\|implementing is stage" README.md SYSTEM_INVARIANTS.md src/v2/README.md` | 1 | 0 совпадений |
| 5 | `node --import tsx src/v2/cli.ts --help \| grep -in "cancel"` | 0 | строки 46/47/54; строка 47 = новый cancel-help |
| 6 | `node --import tsx --test src/__tests__/v2/cli-board.test.ts` | 0 | tests 83, pass 83, fail 0 |
| 7 | `node --import tsx --test src/__tests__/v2/card-stack.test.ts src/__tests__/v2/cli-stack.test.ts` | 0 | tests 74, suites 12, pass 74, fail 0 |
| 8 | `npm run typecheck` (`tsc --noEmit`) | 0 | без ошибок |
| 9 | `git diff --check` | 0 | whitespace-ошибок нет |
| 10 | `npm test` (полный набор) | 0 | tests 1068, suites 147, pass 1068, fail 0, cancelled 0 |
| 11 | `git diff --stat HEAD -- README.md` | 0 | пусто (корневой README не изменён) |
| 12 | `git status --short` | 0 | только C1–C12: `SYSTEM_INVARIANTS.md`, `src/v2/README.md`, `src/v2/cli.ts`, код/тесты 2b, `PLAN.md`/`SPEC.md` untracked |

### CLI help (факт)

```
46:  --board-task <act>   Board mutation: add|set-flow|claim|start|submit|accept|rework|retry|block|cancel|await-spec|spec-ready|reset-stack
47:  --board-task cancel  Stack card in claimed/running/review; running needs owner claim or lead and stops at the next safe boundary
54:  --board-token <tok>  Claim token for start|submit|block|cancel
```

Сверка с `cli.ts`: `runBoardTask` → `board.cancel(id, actor, options.boardToken)`
(`src/v2/cli.ts:1884`); `Board.cancel` допускает `claimed/running/review` (и
session-статусы) и `assertOwnerIfLive` требует matching `claim_token` либо
team lead (`src/v2/board.ts:1059,1069,1344-1374`). Значит help-утверждение
«claimed/running/review … owner claim or lead … safe boundary» соответствует
коду; safe-boundary гарантирует runner (re-read доски перед сессией/commit/merge),
а tombstone пишется через lock/CAS (`cancelCardWithCas` → `updateCard`).

## Acceptance C12

- [x] **README 2b.** `src/v2/README.md`: staging-абзац заменён секцией
  «Implementing, verifying, closing» (plan_review pass → `phase=implementing,
  status=running`, последовательные карточки, один card rework, replan,
  escalation, closing/close-report); добавлены:
  - per-card cross-process lock `card.lock` (живой owner ждётся, dead — takeover
    по pid, чужой — отказ, не реентрантный, только короткая запись);
  - hash guard для implementer/verifier/closing и внешних commit/merge;
  - resume (currentCard при живом worktree/том же attempt; иначе с карточки 1,
    approval/PLAN/ledger сохраняются; cross-run по `task.stackRun`);
  - cancel `claimed/running/review`, owner/lead, safe boundary, `stack_run`
    сохраняется, resume запрещён, close-report byte-identical;
  - external merge (commit→merge→post-gate→submit→accept, done только после
    passed-гейта, stack сам не мержит), no-changes → `blocked` (не review),
    worktree/branch lifecycle до merge, `keepWorktrees`/rollback как session;
  - изоляция двух stack-карточек (одна blocked / одна done, exit 2).
  «Ограничения текущего среза»: 2b-путь описан, live-CLI `flow=stack|stack_strict`,
  cost reconciliation, `appliedUsageKeys`, per-agent budget — «остаются 2c и
  сейчас выключены». v7 больше не подписан «phase 2a». `--board-flow` stack →
  `invalid_input` до cost-гейта 2c. Таблица файлов: `card-stack` → phase 2b,
  добавлен `stack-card.ts`.
- [x] **C16.** `SYSTEM_INVARIANTS.md` раздел «C16 — board phase 2b»: schema v7;
  один writer `card-checkpoint` + per-card lock + CAS; start order; cross-run/retry
  (D1 сохраняет attempt); recovery (implementing/verifying/closing → blocked,
  awaiting_spec без approval → паркинг); допустимые phase/status; plan_review pass
  → implementing в том же dispatch; Q5 (assignee/model → только implementer,
  cost-preflight/per-agent budget не в 2b); hash guard; safe-boundary cancel;
  external merge; worktree lifecycle; изоляция; cost 2b (`costKnown=false`,
  `--max-cost` → `cost_not_ready`).
  Не ослаблено: «Gate, merge and accept rules are not weakened» (line 466);
  «The gate/merge/accept contract is unchanged and not weakened» (line 482).
  Никаких обещаний 2c: `appliedUsageKeys`, reconciliation, per-agent mini-stack
  budget, live-CLI `flow=stack|stack_strict` и live smoke явно оставлены 2c и
  «not implemented or promised by 2b» (lines 454, 478, 482).
- [x] **CLI help cancel.** Строка 47: `claimed/running/review`; `running` — owner
  claim или lead; safe boundary. Совпадает с `cli.ts`/`board.ts` (см. выше).
- [x] **Нет stale-утверждений.** Проверки #1–#4: ни «staging 2a», ни «plan
  accepted; implementing is stage 2b», ни «implementing не запускается». Корневой
  `README.md` не тронут (#11) и не содержит staging/2a/implementing-утверждений
  (grep exit 1), правка ему не требовалась.
- [x] **Ложные doc-комментарии в `card-stack.ts` убраны.** Единственное
  совпадение (`grep "2a\|staging\|stage 2b"`) — строка 1077, корректный
  комментарий о переходе в implementing, а не утверждение о staging-останове.

## Границы

- **C13 не начат.** Файла `.context/code-verification-report-board-phase2b.md`
  нет; у C13 в `PLAN.md` нет строки `Status: done`; C12 отмечен
  `[x] done — 2026-12-08`.
- **SPEC не менялся.** `SPEC.md` mtime `2026-12-08T00:08`, тогда как C12-правки —
  `20:41–20:43`; содержимое соответствует активному 2b (§3.5.12 требует именно
  этот docs delta).
- **Архив не менялся.** `find tasks -newer PLAN.md` — пусто; `git status --short
  tasks/` — пусто.
- **Корневой README** идентичен HEAD (`git diff --stat HEAD -- README.md` пусто).
- **Изменённые файлы C12:** `SYSTEM_INVARIANTS.md` (+38/−18), `src/v2/README.md`,
  help-строка и cancel-проводка в `src/v2/cli.ts`, `PLAN.md` (отметка C12).
  Кода вне 2b/доков не появилось.

## Проход F/G/H

- **F (соответствие плану):** C12 выполнен в полном объёме: README, C16, CLI help,
  root README (не требовался), ложные комментарии убраны. Реализация соответствует
  плану.
- **G (регрессии):** help-строка аддитивна; `cancel` делегирует в существующий
  `board.cancel` + `updateCard` (CAS), контракт не изменён. Изменённый код
  покрыт: `cli-board.test.ts` 83/83 (cancel claimed/running/review, non-owner,
  missing/broken card, byte-identical close-report), полный `npm test` 1068/1068.
  Деградации зависимостей/скрытого состояния в C12 нет.
- **H (качество):** артефактов-мусора, закомментированного кода и пустых catch в
  затронутых доках/help нет; границ проекта не нарушено.

## Что не проверено

- **Live/paid** прогон не запускался (запрещено констрейнтом): утверждения
  README/C16 о live-поведении проверены только кодом и тестами, не живой сессией.
  Это работа C13 (live smoke) / 2c.
- **Полное 1:1 доказательство** каждого семантического утверждения README о
  implementation — вне mechanical-scope C12; e2e-верификация — C13.
- У `SPEC.md`/`PLAN.md` нет committed-базлайна (untracked), поэтому «SPEC не
  менялся» подтверждён mtime и совпадением содержимого со scope 2b, а не git-diff.
- Мелочь (не дефект C12): заголовок help-теста `cli-board.test.ts:1903` всё ещё
  гласит «phase 2a flags». Это описание теста, не пользовательский док и не
  обещание 2c; на DoD C12 не влияет.
