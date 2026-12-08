# Code verification — C11 phase 2b (retirement staging 2a)

- Дата: 2026-12-08
- Проект: `/mnt/disk-e/vibecoding/Project-Systems/deus`
- HEAD: `ded3253` (+ незакоммиченные C1–C11)
- Карточка: `PLAN.md` C11 (строки 1188–1257), `Status: [x] done — 2026-12-08`
- SPEC: §3.5.9, §1.4, §11.4 (2b), §3.6
- Режим: чтение кода + запуск проверок. Код/тесты/SPEC/PLAN/README не менялись.

## Verdict

**pass** — staging-ветка/тип/сообщение/recovery-нормализация 2a удалены, `plan_accepted` отсутствует, auto-approval продолжает planning+implementing в том же прогоне, cap/бюджет на месте, `flow=session` не затронут. Все исполненные проверки зелёные. Мёртвых staging-ожиданий в тестах нет.

```text
Defect class: none
```

## Выполненные проверки (команда → exit → вывод)

| # | Команда | Exit | Итог |
|---|---|---|---|
| 1 | `grep -rn "plan accepted; implementing is stage 2b\|plan_accepted\|staging 2a" src/v2 src/__tests__/v2` | 0 | единственное совпадение — `src/v2/README.md:757` (C12) |
| 2 | `grep -rni staging src/v2/card-stack.ts src/v2/team.ts src/__tests__/v2/team.test.ts src/__tests__/v2/card-stack.test.ts` | 1 | пусто |
| 3 | `grep -rn "stagingCardExtra" src/` | 1 | пусто |
| 4 | `node --import tsx --test src/__tests__/v2/team.test.ts` | 0 | tests 133 / pass 133 / fail 0 |
| 5 | `node --import tsx --test src/__tests__/v2/card-stack.test.ts` | 0 | tests 64 / pass 64 / fail 0 |
| 6 | `npm run typecheck` (`tsc --noEmit`) | 0 | пусто |
| 7 | `git diff --check` | 0 | пусто |
| 8 | `npm test` (полный) | 0 | tests 1068 / pass 1068 / fail 0 / ~35.9 s |
| 9 | `grep -n "MAX_PHASE_TRANSITIONS\|phaseTransitionBudget" src/v2/card-stack.ts` | 0 | :152 `=128`, :160-164 бюджет, :2174/:2250 передача в dispatch |
| 10 | `git status --short` | 0 | C11-файлы + C1–C10; `README.md`/`SYSTEM_INVARIANTS.md` не изменены (grep exit 1) |

Дополнительно по диффу рабочего дерева: удалено 37 строк с `plan_accepted`/`staging` в тестах team/card-stack; добавлено строк с `plan_accepted` — 0; удалено `plan_accepted` в `src/` — 25.

## Acceptance C11 (по пунктам)

### 1. `CardStackResultStatus` без `plan_accepted`; ветки/сообщения/комментарии удалены
- `src/v2/card-stack.ts:117-123`: union ровно `awaiting_spec | blocked | failed | interrupted | cancelled | succeeded`.
- `dispatch` (`card-stack.ts:2129-2188`): `implementing/verifying/closing` идут в свои `runImplementing/runVerifying/runClosing` (`:2157-2162`), нет раннего `return plan_accepted`.
- `team.runStackTask` switch (`team.ts:1381-1505+`): `awaiting_spec`, `blocked/failed/interrupted`, `cancelled`, `succeeded`, `default`; ветки `case "plan_accepted"` и сообщения `plan accepted; implementing is stage 2b` нет.
- `grep -rn "plan accepted\|implementing is stage" src/ --include=*.ts` → exit 0 без вывода.
- Комментарии «staging 2a»/«2b заменит» в `card-stack.ts`/`team.ts` отсутствуют (проверка #2; `staging` остался только в `apply.ts` в смысле git-index, к карточкам не относится).

### 2. Auto-approval `questions=[]` → planning+implementing в том же прогоне; полный путь до done
- `finalizeDiscover` (`card-stack.ts:706-712`): `flow=stack && questions.length===0` → `approveSpec(... "auto")`, `onProgress(planning)`, `return { advance: approved }`; `dispatch` продолжает цикл (`:2167-2179`).
- `card-stack.test.ts:386` «auto-approves flow=stack with no questions and records usage»: `status=succeeded`, `phase=closing`, `approval.mode=auto`, usage-порядок architect→planner→reviewer→implementer→verifier→implementer (то есть planning и implementer в одном вызове), артефакты implement/verify/close на месте.
- `team.test.ts:3423` «C7: plan review pass continues implementing in the same run…»: вызовы `["discover","plan","plan-review","implement-card-1"]`, во время implement `phase=implementing, status=running, board=running`, `blocked=0`, финал `board=done`, `merged=1` → полный путь до `done`.
- `card-stack.test.ts:1126` «runs the accepted plan to succeeded and stays terminal on rerun»: повторный вызов не открывает сессий.
- Resume/cancel/external merge: тесты C8/C10 в прогоне team зелёные («same-run resume…», «lost worktree restarts implementing…», «another attempt…», «cross-run reuse…», «a cancelled card does not resume…», все C10 merge/guard кейсы). Структура `completeExternalTask` (`team.ts:713+`, guard перед commit `:722`, guard внутри mergeLock `:750+`, stack-вызов `:1509+`) совпадает с verified C10 (`.context/code-verification-report-c10-phase2b.md`).

### 3. `MAX_PHASE_TRANSITIONS=128` и `phaseTransitionBudget` сохранены
- `card-stack.ts:152` `export const MAX_PHASE_TRANSITIONS = 128;`
- `:154` `MIN_PHASE_TRANSITIONS = 16` (floor до плана), `:160-164` `min(128, max(16, 8*n+8))`.
- Бюджет вычисляется из `plan.json.cards.length` (`:2170-2177`, `:2246-2251`) и передаётся в `dispatch`; cap-тест `card-stack.test.ts:1177` (16/72/128), `:1201` (8 карточек без лимита), `:1214` (инъекция бюджета 3 → cap срабатывает) — зелёные.

### 4. Тесты 2a staging переписаны/удалены, мёртвых ожиданий нет
- `stagingCardExtra` удалён (grep exit 1); тест «returns plan_accepted for implementing/running and marks it blocked» удалён; вместо него `card-stack.test.ts:720` «resumes implementing/running and runs the accepted plan to succeeded».
- Recovery-тесты переименованы: `team.test.ts:3202` «normalizes a running implementing card to a blocked retry» и `:3235` «leaves an already-blocked card alone…» — проверяют обычную C7-семантику (`did not finish the stack card` + `retry`), не staging.
- `grep -rni staging` по team/card-stack тестам — пусто; мёртвых ожиданий `plan_accepted` в тестах нет (проверка #1).

### 5. Recovery staging-нормализации нет
- `team.ts:2216-2228`: любой незавершённый `running`-card (включая `implementing`) → `markCardBlocked` + `block("…did not finish the stack card…retry…")`; комментарий «Implementing is no different from any other phase» (`:2221-2222`). Валидный `blocked` остаётся человеческой точкой retry (`:2219`).

### 6. `flow=session` не изменён
- Роутинг: `runTask` (`team.ts:1610`) `if (task.flow !== "session") return runStackTask(...)`, session-путь ниже не тронут.
- Session-регрессия в team-прогоне: «keeps the session path untouched when card-stack is wired» (`team.test.ts:2785`), «runs a session card even when a stack card has an unknown assignee» (`:2864`); `stackRun` для session-карточек остаётся `undefined` (`:2803`, `:2822`). Прогон 133/133.

## Границы

- **C12 не начат:** `src/v2/README.md` и `SYSTEM_INVARIANTS.md` не изменены (`git status` их не содержит). Staging-текст намеренно оставлен: `src/v2/README.md:757,1276,1333`, `SYSTEM_INVARIANTS.md:442,444,450,452`. C11-задание прямо относит это к C12.
- **SPEC/инварианты C11 не правил:** новые `SPEC.md`/`PLAN.md` не отслеживаются git, поэтому VCS-диффа нет; проверено, что C11 отмечена `[x] done — 2026-12-08` (строка 1257), а содержание карточки совпадает с поведением кода.
- Scope creep в поведении не выявлен: все C11-изменения относятся к четырём заявленным файлам; остальные модификации — C1–C10.

## Наблюдения (не блокируют)

1. Устаревший doc-comment в `src/v2/card-stack.ts:61-66`: «It owns only discover/approval/pause: it never touches the board and never starts a planning session (that is phase 2a C7)» — ложь после C7/2b (planning запускается). Строка унаследована из `faf5168` и не является буквальным «staging 2a», поэтому формально не нарушает C11. Также `:2191` «Run one phase-2a step» — устаревшая формулировка. Рекомендую поправить вместе с C12 (docs delta), отдельного дефекта C11 нет.
2. Имя `run-blockedstage` в `team.test.ts:3239` («stage» в идентификаторе) — косметика, не staging-ожидание.

## Что не проверено и почему

- **Изоляция C11-диффа:** C1–C10 незакоммичены, `git diff` кумулятивный от `ded3253`; отдельный C11-коммит/стейш отсутствует. Проверял по текущему состоянию кода и executed-тестам, а не по изолированному C11-диффу.
- **Доказательство «C11 не менял SPEC/PLAN»** невозможно через git: `SPEC.md`/`PLAN.md` untracked. Проверено только содержимое (C11 `[x]`, C12 без Status) и отсутствие правок доков/инвариантов.
- **Live/paid прогоны не запускались** (запрещено условием), graphify не запускался (не блокирует verify).
- **Полная изоляция C8/C10-регрессий от C11:** подтверждена поведенчески (соответствующие тесты зелёные и код внешнего финализатора совпадает с verified C10), но не через diff-срез.
- **Первичный прогон `npm test`** дал 1068/1068 с первого раза; известный тайминг-флейк `card-lock` (из отчёта C10) в этом прогоне не проявился.

## Итоговая строка

```text
Defect class: none
```

**Verdict: pass.** C11 соответствует SPEC §3.5.9 и PLAN C11: staging-код/сообщения/тесты удалены, auto-approval не сломан, cap 128 и динамический бюджет сохранены, `flow=session` не затронут, C12 не начат. Числа: team 133/133, card-stack 64/64, полный `npm test` 1068/1068, typecheck 0, `git diff --check` 0.
