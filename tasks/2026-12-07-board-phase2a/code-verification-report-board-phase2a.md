# Верификация этапа 2a — сводный отчёт (C12)

- Task: `2026-12-07-board-phase2`, card **C12** (verify 2a + evidence)
- Baseline: HEAD `9e1a07c` + незакоммиченные C1–C11
- Дата: 2026-12-07
- Режим: только чтение и запуск проверок; код/тесты/SPEC/PLAN/README не менялись
- SPEC: `Status: confirmed`, §3.4, §11 с пометками `(2a)`
- PLAN: `Status: accepted — phase 2a`, C12 (`Status` не проставлен — карточка в работе)

## Verdict

**pass**

```text
Defect class: none
```

Все executed-проверки 2a зелёные; покрытие §11 с пометкой `(2a)` подтверждено
тестами и fake-executor smoke. 2b/2c не начаты. Живой/платный прогон не
выполнялся и не требуется на 2a.

## Команды, exit codes, числа

| # | Команда | Exit | Результат |
|---|---|---|---|
| 1 | `npm run typecheck` | 0 | `tsc --noEmit`, диагностик нет (`/tmp/opencode/c12-typecheck.log`) |
| 2 | `TMPDIR=/tmp/opencode npm test` | 0 | `tests 980`, `suites 138`, `pass 980`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 30926.97` (`/tmp/opencode/c12-full-test.log`) |
| 3 | `git diff --check` | 0 | вывод пуст, whitespace-ошибок нет |
| 4 | `TMPDIR=/tmp/opencode node --import tsx --test src/__tests__/v2/{board,card-checkpoint,card-stack,cli-board,board-graph,team,cli-team,lead}.test.ts` | 0 | `tests 412`, `suites 42`, `pass 412`, `fail 0`, `duration_ms 28415.10` (`/tmp/opencode/c12-targeted.log`) |
| 5 | `TMPDIR=/tmp/opencode node --import tsx /tmp/opencode/c9-smoke.mts` | 0 | независимый e2e smoke: `total 32`, `failed 0` |
| 6 | `TMPDIR=/tmp/opencode node --import tsx /tmp/opencode/c8-smoke.mjs` | 0 | `SMOKE-A RESULT: ok`, `SMOKE-B RESULT: ok` (crash-окно C7-pass↔board.block, retry early-skip) |
| 7 | `test -f .context/code-verification-report-board-phase2a.md` | 0 | файл создан этим отчётом |

Целевой набор (#4) — это файлы, затронутые C1–C11: `board` (C1/C2/C5),
`card-checkpoint` (C3), `cli-board` (C4/C5/C10/C11), `card-stack` (C6/C7),
`team`/`cli-team` (C8/C9), `board-graph` (C10), `lead` (C2).

Тесты и smoke используют fake executor и временные git-репозитории в
`/tmp/opencode`; в целевых файлах нет `fetch`/`http`/живого клиента
(`grep` по `createOpenCode|OpenCodeClient(|fetch(|http|4096|apiKey` — пусто).
Живых/платных сессий прогон не создавал.

## Покрытие SPEC §11 (2a)

| § | Пункт (2a) | Evidence (executed) | Итог |
|---|---|---|---|
| 11.1 | v6→v7 миграция: строки/индексы/`model`/`attempt`/`execution_ref`, `PRAGMA` `flow`/`stack_run`, CHECK 3 значения, `user_version=7` | `board.test.ts:1142` (строки/model/attempt/refs/events/indexes), `:1315` (CHECK), `:1422` (default session, stack accepted, bogus rejected) | pass |
| 11.1 | Повтор v7 идемпотентен; v5→v7, v4→v7; v6 read-only не мигрирует; version>7 ошибка | `board.test.ts:1292`, `:466` (idempotent reopen), `:1063` (v5), `:295` (v4), `:1336` (v5 readonly), `:1368` (v6 readonly, flow=session), `:1401` (newer version) | pass |
| 11.1 | Старые строки `flow=session`, `stack_run=NULL` | `board.test.ts:1368`; smoke C1 `flow` в строке = session | pass |
| 11.1 | `--board-flow session` создаёт session, default session, неизвестное — exit 1 без задачи | `cli-board.test.ts:1457` (session/default), `:1491` (bogus/live stack rejected before create) | pass |
| 11.1 | live-CLI `stack/stack_strict` → `invalid_input` до 2c; Board API/флаг создаёт значение | `cli-board.test.ts:1491`; `cli-team.test.ts:293` (live CLI без stack-runtime); `board.test.ts:1422` (API создаёт stack/stack_strict) | pass |
| 11.1 | `flow=session` не получает `stack_run`/`card.json`; stack с выключенным флагом не мутирует доску/worktree и не создаёт сессию | `team.test.ts:2719` (session path без stackRun/card), `:2741` (stack без runtime: backlog, нет `.deus/runs`, calls 0); `card-checkpoint.ts` отвергает `flow=session` (`card-checkpoint.test.ts:237`) | pass |
| 11.2 | stack + пустые вопросы → auto-approval: `approval.mode=auto`, `spec.hash==approval.hash`, `phase=planning`, доска не awaiting_spec, planning в том же прогоне | `card-stack.test.ts:363`; C9 smoke A1–A5 (calls `discover,plan,plan-review`) | pass |
| 11.2 | stack + непустые вопросы → `phase=awaiting_spec`, `status=waiting`, доска awaiting_spec, exit 2, planning нет, `team.json` waiting/awaitingSpec | `card-stack.test.ts:400`; `team.test.ts:400`-ветка; C9 smoke C3 | pass |
| 11.2 | `stack_strict` + пустые → всегда awaiting_spec, approval только после spec-ready | `card-stack.test.ts:420` | pass |
| 11.2 | `spec-ready` stack: confirm Status, hash точных байтов, approval, `phase=planning`, доска backlog; модель/сессия/расход нет, `attempt` не меняется | `cli-board.test.ts:2118`, `:2153`, `:2179` (no-op); `card-checkpoint.test.ts:544`, `:561`, `:568` | pass |
| 11.2 | `spec-ready` stack с отсутствующим/пустым SPEC или битым/чужим `card.json` → ошибка, доска awaiting_spec, событие/approval не теряются | `cli-board.test.ts:2272`, `:2293`, `:2323`; `card-checkpoint.test.ts:625` | pass |
| 11.2 | `spec-ready` обычной карточки без файла SPEC успешен, `attempt` не меняется, `.deus`/card.json не создаются | `cli-board.test.ts:2340` (phase-1 status-only) | pass |
| 11.2 | Правка SPEC после approval блокирует planning; возврат байтов → resume; mismatch не создаёт новую paid-сессию | `card-stack.test.ts:815` («blocks an edited SPEC… resumes after restore»), `:655`, `:944`; C8 smoke B (`SPEC.md changed after approval`, exit 2) | pass |
| 11.3 | Начальный `card.json` до первой paid-сессии; падение attach↔card не оставляет вечный blocked; след. прогон создаёт checkpoint для того же `stack_run`, discover без второго attach | `team.test.ts:2821` (card до executor), `:2889` (R1(a) missing card → backlog → recreate), `:3032` (artifacts без card / битый card → blocked без сессии) | pass |
| 11.3 | Падение `card.phase=awaiting_spec` ↔ `board.awaitSpec`: след. прогон идемпотентно парковывает доску, сессии нет | `team.test.ts:3007` (R1(d) parks awaiting-spec без сессии); `card-stack.test.ts:438` (idempotent awaiting) | pass |
| 11.3 | Падение approval в card ↔ spec-ready доски: повторный `spec-ready` идемпотентен, approval не дублируется | `cli-board.test.ts:2153`; `card-checkpoint.test.ts:568` | pass |
| 11.3 | `retry`/`spec-ready` → новый `--team-run` с другим `runId` использует старый `stack_run`, второй card не создаёт, discover не повторяет | `team.test.ts:2859` (cross-run B), `:3269` (retry early-skip), `:3314`, `:3337` | pass |
| 11.3 | `--resume` с тем же `runId` продолжает с durable-фазы; discover/planning/review не повторяются | `team.test.ts:3372` (calls 0), `:3337` (discover не повторён) | pass |
| 11.3 | `card.json` с чужим `taskId`/`stackRun`/version → blocked, `invalid_checkpoint`, без paid-сессии | `card-checkpoint.test.ts:158/164/173` (read reject); `card-stack.test.ts:293`; C8 smoke B (`invalid_checkpoint`, exit 2) | pass |
| 11.4 | Planner 1–8; 9+ один plan-limit rework, второй blocked; `planRework` независим; PLAN/plan.json атомарны; SPEC/PLAN hash до plan_review | `card-stack.test.ts:705`, `:734`, `:750`, `:815` (SPEC hash), `:896`/`:909`/`:925`/`:944` (PLAN/SPEC hash до review) | pass |
| 11.4 | `flow=session` регрессия: одна executor-сессия, прежние prompt/gate/merge/accept, `stack_run` не появляется | `team.test.ts:2719` (session рядом с wired card-stack: 1 executor call, review, stackRun undefined); полный набор 980/980 (phase-1 зелёный) | pass |

## e2e-проверки через fake executor

| Сценарий C12 | Evidence | Итог |
|---|---|---|
| **R1 оба crash-окна** через `runCodingTeam`: attach↔card и card↔awaitSpec → park/backlog, а не вечный blocked; recovery не создаёт сессию | `team.test.ts:2889` (R1(a)), `:3007` (R1(d)); `card-stack.test.ts:507/528/543` (adoption без сессии); smoke R1 | pass |
| **recovery без сессии** (R2(б)-(г)): blocked+no card → backlog; повтор `recoverStack` no-op; backlog+stack_run продолжает checkpoint | `team.test.ts:2928` (R2(b)), `:2952` (R2(c) no-op), `:2976` (R2(d)) | pass |
| **restore→resume**: SPEC изменён → blocked; байты восстановлены → planner стартует; новой paid-сессии до restore нет | `card-stack.test.ts:815`; C8 smoke B (calls только после restore) | pass |
| **session + stack assignee (m2)**: session-карточка рядом со stack-карточкой с неизвестным assignee выполняется, прогон не падает | `team.test.ts:2798` (session `review`, stack `awaiting_spec`, `errors 0`) | pass |
| **stack + maxCost (m5)**: `cost_not_ready`, не тихий exit 0 | `team.test.ts:2762` (порядок flow→cost; `cost_not_ready`); `card-stack.test.ts:283` (maxCost до executor); CLI `TeamError`→exit 1 (`cli-team.test.ts:101`) | pass |
| **costKnown=false** для любой card-stack | `team.ts:679` (базовый результат) и recovery-ветка; `card-stack.test.ts:455` (unknown cost не ноль); C9 smoke A6–A8/B10 (`summary.costKnown=false`, `appliedUsageKeys` отсутствует) | pass |
| **live stack invalid_input** | `cli-team.test.ts:293`; `cli-board.test.ts:1491` | pass |
| **v6 read-only** не мигрирует | `cli-board.test.ts:2080`; `board.test.ts:1368`; board-graph parity `cli-board.test.ts:1898` | pass |
| **`--board`/`--board-graph` read-only**, без `.deus`/миграции/платных вызовов | `cli-board.test.ts:2059` (`--board` no migration/events/.deus), `:884` (graph read-only), `:2034` (`stack: missing`, exit 0) | pass |

## Границы 2a ↔ 2b/2c

- **2b/2c не начаты.** В `PLAN.md` у C1–C11 стоит `Status: [x]`; у C12 строки
  `Status:` нет. Внешний merge/accept/implementing-сессии отсутствуют: C9 путь
  останавливается на `implementing/blocked` (`team.ts:878-882`, reason
  «plan accepted; implementing is stage 2b»), тест `team.test.ts:3213`.
- **Session phase 1 не сломана.** Полный `npm test` 980/980; отдельный
  regression-тест `team.test.ts:2719` подтверждает прежний session-путь при
  подключённом card-stack.
- **`--board`/`--board-graph` read-only.** `cli-board.test.ts:2059`, `:884`;
  `stack: missing` warning, exit 0 — `:2034`.
- **live-CLI stack invalid_input.** `cli-team.test.ts:293`,
  `cli-board.test.ts:1491`.
- **Дифф в границах 2a.** `git status --short`: изменены `SYSTEM_INVARIANTS.md`,
  `src/v2/{board,cli,store,team}.ts`, `src/v2/README.md`,
  `src/__tests__/v2/{board,cli-board,cli-team,lead,team}.test.ts`; новые
  `SPEC.md`, `PLAN.md`, `src/v2/{card-checkpoint,card-stack}.ts` и их тесты.
  Неожиданных файлов вне 2a нет. `TODO/FIXME` в новом коде не найдено;
  `console.log` только в `cli.ts` как пользовательский вывод.
- **`costKnown` fail-closed.** `team.ts:679` ставит `costKnown:false` в базовом
  результате stack-пути (и в recovery), т.е. для любой card-stack-карточки, а не
  только при пустом ledger.

## Что не проверено

- **Живой/платный прогон** (`flow=stack|stack_strict` в live-CLI) — запрещён на
  2a и не выполнялся; это 2c.
- **Cost reconciliation** `card.json`↔`team.json`, `appliedUsageKeys`,
  per-agent budget — 2c, не входит в 2a.
- **Внешний commit/merge/accept для stack-карточки**, implementer/verifier/
  closing-сессии, resume по worktree — 2b.
- README-примеры сверялись кодом в C11, буквально не исполнялись.
- «Ни один тест не создаёт реальную сессию» подтверждено архитектурой тестов
  (fake executor, нет сетевых вызовов в целевых файлах) и фактом зелёного
  прогона без живого сервера OpenCode; это не runtime-трассировка.

## Открытые пункты 2b/2c (из PLAN §3)

- **2b:** `currentCard`, `cardRework`/`cardPlanRework`, `gateAttempt`,
  `cardEscalated`; implementer/verifier/closing и внутренний gate; hash guard
  перед implement/closing и внешним commit/merge; resume по worktree/attempt;
  safe-boundary `cancel` во время running; внешний merge/accept, изоляция
  провала двух stack-карточек; снятие staging-останова C9.
- **2c:** pending/complete ledger и reconciliation, `appliedUsageKeys`,
  per-agent budget; preflight всех ролей; включение live-CLI
  `flow=stack|stack_strict`; live smoke и финальный `SYSTEM_INVARIANTS.md` C16.

## Defect class

```text
Defect class: none
```

Расхождений с SPEC §11 (2a) и PLAN C12 не найдено; проверки исполнены, не
«должно работать».
