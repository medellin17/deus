# PLAN: карточка-мини-стек — implementing + external merge (phase 2, этап 2b)

> Task: `2026-12-07-board-phase2b`
Status: accepted — 2026-12-08 (plan review pass; 0 Critical / 0 Major)
> Rework 1: 2026-12-08 — закрыты M1–M7 и m1–m10 из
> `.context/plan-review-report-phase2b.md`; см. раздел «Rework 1» в конце.
> Rework 2: 2026-12-08 — закрыты N1–N4 из re-review; см. раздел «Rework 2».
> SPEC: [`SPEC.md`](SPEC.md) — `Status: active`, активный этап **2b**
> SPEC-разделы 2b: §3.5 (границы), §3.6 (DoD), §11.3/§11.4/§11.6 с пометкой
> `(2b)`, §11.7 (сериализация `card.json`), §15 (предусловие lock+CAS)
> Baseline: HEAD `ded3253` (2a архивирована)
> 2a-архив: [`tasks/2026-12-07-board-phase2a/`](tasks/2026-12-07-board-phase2a/)
> — `SPEC.md`, `PLAN.md` (раздел «Не входит в 2a: 2b/2c»), `STATUS.md`,
> `code-verification-report-board-phase2a.md`,
> `code-verification-report-c3-phase2a.md`
> Дата: 2026-12-08
> Порядок: C1 → C2 → C3 → C4 → C5 → C6 → C7 → C8 → C9 → C10 → C11 → C12 → C13.
> Карточки исполняются строго последовательно, по одной. Параллельный запуск
> карточек плана не планируется.

## 0. Scope 2b

План покрывает ровно SPEC §3.5 и DoD §3.6:

1. межпроцессный per-card lock для read-modify-write `card.json`, CAS
   сохраняется (§11.7, §15);
2. implementing-цикл внутренних карточек в одном worktree карточки доски:
   implementer → runner gate → verifier → один card rework → closing;
   `currentCard`, `cardRework`, `cardPlanRework`, `gateAttempt`,
   `cardEscalated`; последовательно, без параллельных внутренних карточек;
3. Q5-маршрутизация: `assignee`/`model` карточки влияют только на
   implementer-шаг; architect/planner/reviewer/verifier получают stack-профиль;
   неизвестный агент/модель — ошибка до claim/сессии;
4. hash guard перед implementer/verifier/closing-сессиями и перед внешним
   `commitWorktree`/`mergeBranch`;
5. удаление staging-останова: `plan_review pass` продолжает implementing в том
   же прогоне, доска остаётся `running`; искусственный `blocked` убирается;
6. resume по worktree/attempt: `currentCard` при живом worktree, иначе
   implementing с карточки 1 с сохранением approval/PLAN/ledger; same-run и
   cross-run;
7. safe-boundary `cancel` в `claimed/running/review`: runner проверяет доску
   перед новой сессией/commit/merge, новые сессии и merge не запускаются;
8. внешний `commit`/`merge`/post-merge gate/`submit`/`accept` для stack-карточки
   через прежний путь; `done` только после gate; изоляция провала двух
   stack-карточек; worktree сохраняется до accept;
9. retirement staging-кода/сообщений и тестов, которые фиксировали 2a-останов;
10. docs delta: `src/v2/README.md`, `SYSTEM_INVARIANTS.md` C16, CLI help — без
    обещаний 2c;
11. финальная верификация 2b с evidence на fake executor, без live/paid.

**Явно не входит (2c), не реализуется и не обещается этим планом:**

- pending/complete `usageKey`, `appliedUsageKeys`, reconciliation
  `card.json ↔ team.json`, exactly-once стоимость;
- per-agent budget mini-stack, cost cap/preflight ролей, unknown/cap;
- включение live-CLI `flow=stack|stack_strict`; live smoke;
- финальный C16 для 2c и live evidence.

В 2b стоимость остаётся в текущем поведении 2a: сессии добавляют записи в
`card.json.usage`; агрегат `team.json` не сверяется; любой stack-результат —
`costKnown=false`; `--max-cost` + stack по-прежнему отказывает до сессии
(`cost_not_ready`).

**Не ослабляется:** gate, verdict, merge, post-merge gate, `submit`, `accept`.
Никаких auto-accept, auto-merge, per-card merge, параллельных внутренних
карточек. `flow=session` регрессионно не меняется.

## 1. Design brief

### 1.1. Источник истины и один writer

| Состояние | Где живёт | Единственный writer | Читают |
|---|---|---|---|
| `status`, `flow`, `stack_run` карточки | `board.db` v7 | `Board` (`board.ts`) | team, CLI, graph |
| фаза/approval/hash/plan/ledger/прогресс карточки | `card.json` | `card-checkpoint` (`card-checkpoint.ts`) | team, CLI `--board`, CLI `spec-ready` |
| lock карточки | `.deus/runs/<stackRun>/<taskId>/card.lock` | `card-checkpoint` (внутренняя деталь) | только writer'ы карточки |
| team-агрегат, resume прогона | `team.json` / `run.json` | `team` | team |
| `SPEC.md`, `PLAN.md`, `plan.json`, `questions.md`, артефакты | `.deus/runs/<stackRun>/<taskId>/` | `card-checkpoint` + `card-stack` (runner-owned файлы) | planner/reviewer через prompt, человек, `--board` |

Правила:

- `Board` **не читает** `card.json` и не знает о lock.
- `card-checkpoint` **не пишет** `board.db`.
- `team.ts`/`card-stack.ts`/CLI вызывают API `card-checkpoint`, а не файл.
- Lock — внутренняя деталь `card-checkpoint`; снаружи видны только
  `CardCheckpointError`/`CardConflictError`.
- Lock-файл живёт в `.deus`, рядом с карточкой, не в worktree и не в
  `board.db` (SPEC §15.2.6).
- `SPEC.md`/`PLAN.md` не пишутся в корень проекта и не попадают в worktree.

### 1.2. Состояния 2b

Схема `board.db` не меняется: v7, без новых колонок. Oси состояния — SPEC
§6.1. Разрешённые строки §6.2, существенные для 2b:

| Board | `stack_run` | `card.json` | Смысл в 2b |
|---|---|---|---|
| `running` | set | `running`, `phase=implementing/verifying/closing` | Внутренние карточки исполняются |
| `running` | set | `succeeded`, `phase=closing` | Внутренний stack готов; внешний commit/merge идёт |
| `blocked` | set | `blocked/failed/interrupted` | Внутренняя ошибка; нужен `retry`/reset |
| `blocked` | set | `succeeded` | Внешний merge/post-gate упал после готового stack |
| `review` | set | `succeeded` | Внутренний stack готов; accept ещё не прошёл |
| `done` | set | `succeeded` | Принята; `stack_run` — audit |
| `cancelled` | set | `cancelled` | Отменена; resume запрещён |

Запрещено в 2b (SPEC §6.4, без изменений):

- `board.done` без `card.status=succeeded`;
- `card.status=running` при board `review/done/cancelled` после safe boundary;
- `card.status=succeeded` при `phase=discover/awaiting_spec/planning/plan_review`;
- `card.status=waiting` вне `phase=awaiting_spec`;
- `stack_run`/`flow` меняются в обход `detachStackRun`/`reset-stack`;
- `spec_hash`/`plan_hash` на доске.

Новые поля `card.json` 2b — только optional: `cardEscalated`,
`escalationFeedback`, `verifiedPlanHash`, `preCardFingerprint`,
`reworkFeedback`, `gateFeedback`, `worktreeBranch`, `worktreeBaseCommit`,
`worktreeBaseBranch`. `version` остаётся 1; unknown-поля сохраняются при RMW.

### 1.3. Инварианты и где проверяются

| # | Инвариант | Проверка |
|---|---|---|
| I1 | Каждая RMW `card.json` выполняется под эксклюзивным per-card lock: вызывающий передаёт pre-lock `expectedFileHash`, под lock делается re-read и сравнение; lock держится до конца записи; во время paid-сессии lock не держится | C1/C2 unit; C3 cross-process probe |
| I2 | Lock с мёртвым pid восстанавливается атомарно (один победитель); живой owner не вытесняется; нечитаемый owner моложе grace → busy, старше grace → takeover (по mtime/`utimes`); неоднозначный owner — fail-closed; ожидание 5 c только для живого/читаемого owner | C1/C3 |
| I3 | CAS `expectFileHash` остаётся обязательным после lock: запись идёт по текущему snapshot; stale caller hash → conflict до mutate; файл остаётся валидным; `card.json` пишет только `card-checkpoint` | C2 |
| I4 | Формат `card.json` совместим с 2a: `version=1`, существующие поля не меняются, карточка 2a читается и продолжается; single-process поведение не меняется | C4; 2a-фикстура |
| I5 | Внутренние карточки выполняются последовательно, по одной, в одном worktree карточки доски; отдельный worktree на внутреннюю карточку не создаётся | C5/C10 |
| I6 | `currentCard`, `cardRework`, `cardPlanRework`, `gateAttempt`, `cardEscalated` независимы и ограничены: один card rework, один card plan rework, gate-retry отдельно; второй предел → `blocked` | C4/C5 |
| I7 | Q5: `assignee`/`model` карточки влияют только на implementer; architect/planner/reviewer/verifier — stack-профиль/registry; availability preflight стека и effective implementer-модели — до `board.claim`, без мутаций board/worktree/card | C5 |
| I8 | Hash guard проверяет SHA-256 точных байтов SPEC и пару PLAN.md+plan.json перед каждой implementer/verifier/closing-сессией и перед внешним commit/merge; mismatch → `blocked`, сессия/merge не запускаются | C6 |
| I9 | `plan_review pass` и auto-approval продолжают implementing в том же прогоне; доска остаётся `running`; staging-останов и recovery-нормализация `implementing → blocked` удалены | C7/C11 |
| I10 | Resume: при живом worktree, совпадающем с карточкой/attempt, продолжение с `currentCard`; при потерянном worktree/другом attempt — implementing с карточки 1, approval/PLAN/ledger сохраняются; ledger не дублируется; branch/base durable | C4/C8 |
| I11 | Cancel в `claimed/running/review`: runner на safe boundary проверяет доску, не создаёт сессий и не мержит; review-cancel даёт `card.status=cancelled`, `stack_run` сохранён, resume запрещён | C9 |
| I12 | Внешний путь stack-карточки использует те же commit/merge/post-gate/submit/accept; `done` только при `verification.status=passed` и post-merge gate; no-changes не даёт `done`; внутренний stack сам не мержит | C10 |
| I13 | Провал одной stack-карточки не валит соседнюю: упавшая `blocked`, успешная `done`, team exit 2, `team.json` отражает обе | C10/C13 |
| I14 | Стоимость 2b не расширяется: только `appendUsage`, `costKnown=false` для stack, `--max-cost` + stack отказ, `appliedUsageKeys` не появляется | C2/C5/C13 |
| I15 | Live-CLI `--board-flow stack|stack_strict` и `set-flow` в stack по-прежнему `invalid_input`; live smoke не запускается | C13 |

### 1.4. Границы 2b: кто что делает

| Модуль | 2b-ответственность | Чего не делает |
|---|---|---|
| `lock.ts` | generic advisory file lock (pid, rename-steal, grace) + прежний project lock | не знает про карточки и фазы |
| `card-checkpoint.ts` | per-card lock, `withCardLock`/`updateCard`, short RMW, CAS, валидация optional-полей | не пишет `board.db`, не запускает сессии |
| `card-stack.ts` | phase machine: discover → … → plan_review → implementing → verifying → closing, hash guard, safe-boundary cancel hooks | не переписывает board status, не делает внешний merge/accept |
| `stack-card.ts` (новый) | чистые helper'ы card-уровня (fingerprint, diff, артефакты, routing), общие для `stack.ts` и `card-stack.ts` | не владеет состоянием |
| `team.ts` | старт/resume/worktree, recovery, safe-boundary, внешний commit/merge/submit/accept, изоляция | не второй writer card/board |
| `cli.ts` | cancel stack-карточки в `claimed/running/review`, tombstone через lock/CAS, help | не открывает paid-сессию |
| `worktree.ts` | reuse существующего worktree по явному пути из `card.worktree` | не угадывает состояние работы |
| `README.md`, `SYSTEM_INVARIANTS.md` | правда 2b, C16-дополнение | не обещают 2c |

### 1.5. Ключевые альтернативы и выбор

| Развилка | Выбрано | Почему не иначе |
|---|---|---|
| Сериализация `card.json` | per-card lock `card.lock` + CAS | Только CAS уже измерен: `bothWin=16/30`. `run.lock` на весь team-run заблокировал бы `cancel`/`spec-ready` на время чужого прогона (SPEC §15.3). Lock только вокруг `rename` не защищает RMW. |
| Реализация lock | вынести generic `acquireFileLock` в `lock.ts`, `acquireProjectLock` использует его | Два независимых stale-протокола разойдутся; один generic сохраняет проверенное поведение `run.lock`. Альтернатива — копия в `card-checkpoint` — отклонена как дублирование критической логики. |
| Область lock | короткая критическая секция RMW (snapshot → проверки → запись), не сессия | Держать lock во время paid-сессии значит блокировать `cancel`/`spec-ready` и нарушать §15.2.8. |
| Контракт `updateCard` | caller передаёт pre-lock `expectedFileHash`; под lock re-read+compare, запись по текущему snapshot | Без caller hash два процесса с одним snapshot применят две мутации (`bothWin=2`), что не соответствует §11.7. Re-read без ожидания — lost update. |
| Implementing-цикл | расширить `card-stack.ts` теми же контрактами stack; общие чистые helper'ы вынести | Переиспользовать `runStack` целиком нельзя: `run.json`/`StackState` ≠ `card.json`, другой durable-формат. Дублировать gate/rework логику без выделения helper'ов — риск расхождения; поэтому helper'ы выносятся, state machine остаётся card-specific. |
| Внешний merge | вынести общий финализатор из `runTask` и вызвать для stack-карточки | Дублирование commit/merge/post-gate/rollback — гарантированный дрейф и риск ослабить gate. |
| Resume без worktree | детерминированно начинать implementing с карточки 1 | «Угадать, какие изменения уже есть» нельзя; повторная реализация видна в ledger (SPEC §8.2). |
| Cancel | board.cancel первым, tombstone через lock/CAS; runner проверяет board на safe boundary | Нельзя ждать модель; нельзя мержить после отмены; `stack_run` остаётся audit. |
| Staging | удалить staging-ветки, auto-approval перевести на `advance` | SPEC §3.5.9 требует заменить останов, а не спрятать за флагом; auto-approval — отдельное принятое поведение 2a. |
| Stack `no-changes` | board `blocked`, card `succeeded` evidence, `done` нет | session-parity `submit(skipped)` мог бы дать `done`, а SPEC §3.5.7/§3.6 требуют `verification=passed` + post-merge gate. |
| Stack `retry` attempt | сохранять attempt (D1), session `+1` | SPEC §2.1 описывает retry как сохраняющий attempt; без этого currentCard-resume после retry недостижим. Альтернатива — не менять retry и строить reuse на worktree path; D1 проверяется тестами. |
| Transition budget | `MAX_PHASE_TRANSITIONS` 16 → 128 absolute cap + `phaseTransitionBudget(cards) = 8*cards+8` с floor 16 | План на 8 карточек даёт ~20+ пофазных переходов и упирается в 16 (N1); 72 покрывает rework, 128 остаётся аварийным cap. Поднимать только 16 до 128 без формулы — лишний запас для 1 карточки; убирать cap совсем — потеря защиты от цикла. |
| Post-merge baseline | тот же run-level `baselineBox`, что session-путь; `runStackTask` получает его аргументом | `gateAtHead(deps, undefined)` не отделил бы pre-existing failures от новых (N2). |
| Known implementer models | `options.agents[].model` + `options.model`; card.model — override, не источник | Иначе тест «неизвестная модель» недетерминирован и может отвергнуть валидную модель (N4). |

### 1.6. Lifecycle worktree

- Worktree создаётся один раз на attempt карточки доски; внутренние карточки
  не создают своих worktree.
- Worktree, branch и base сохраняются до завершения внешнего merge; durable
  поля `worktree`, `worktreeBranch`, `worktreeBaseCommit`, `worktreeBaseBranch`
  пишутся в `card.json`.
- Stack `finally` **не удаляет** worktree на `blocked`/`failed`/`interrupted`/
  `cancelled`/merge-провале. Удаление — только после `accept` (или по
  `keepWorktrees`/явному evidence-правилу session-пути). Merge-провал
  сохраняет worktree/branch как evidence.
- Resume: worktree переиспользуется, только если путь из `card.worktree`
  существует, является git worktree проекта и соответствует attempt карточки;
  иначе создаётся новый worktree, implementing начинается с карточки 1.
- `prepareWorkdir` сейчас падает на существующем каталоге; C8 добавляет явную
  ветку reuse, не меняя поведение session-пути.

### 1.7. Resume-матрица 2b (дополнение к SPEC §8.2)

| `stack_run` | checkpoint | Действие 2b |
|---|---|---|
| set | `phase=implementing/verifying/closing`, `status=running/blocked` | hash guard; worktree/attempt совпадает → продолжить с `currentCard`; иначе `currentCard=0`, счётчики карточки сброшены, approval/PLAN/usage сохранены |
| set | `status=succeeded`, `phase=closing` | hash guard; worktree/attempt совпадает → сразу внешний commit/merge; иначе implementing с карточки 1 |
| set | `status=blocked/failed/interrupted` | `retry` → `backlog`, resume по фазе; повторная ошибка → `blocked` |
| set | `status=cancelled` | resume запрещён; только audit |
| set | `review` + cancel | board cancelled, card переведён в `cancelled`; evidence успеха — в событии/артефакте |
| set | `phase=planning/plan_review` | прежнее поведение 2a: hash check, продолжить |

`retry` не повторяет discover/planning, не создаёт второй `card.json`,
сохраняет `flow`/`stack_run`; D1: stack-retry сохраняет attempt, session-retry
увеличивает. Ledger append-only: resume не переписывает старые `usageKey` и не
добавляет запись без новой сессии.
Совместимость с recovery 2a: missing-card/битый card/чужой `taskId` остаются
`blocked` + reset; меняется только staging-ветка `implementing → blocked`.

### 1.8. Точки отказа и деградация

| Окно/точка | Что происходит | Мера |
|---|---|---|
| Lock занят живым процессом | Writer ждёт ограниченно | Понятная ошибка `invalid_checkpoint`/`blocked`; без overwrite |
| Мёртвый owner lock | Карточка навсегда занята | Stale takeover по pid; один победитель |
| Нечитаемый owner | Неясно, жив ли | Моложе grace → busy; старше grace → takeover по mtime; fail-closed при неоднозначности |
| CAS conflict после lock | Кто-то обошёл lock/устарел snapshot | `CardConflictError`; вызывающий перечитывает; файл валиден |
| Hash mismatch перед сессией | SPEC/PLAN изменён после approval | `blocked`; сессия/merge не запускаются |
| Hash mismatch перед merge | Контракт изменён во время implementing | `blocked`; merge не выполняется |
| Внутренний gate/verifier упал | Лимит rework/escalation | `card.status=blocked`, доска `blocked`, внешний merge не запускается |
| Worktree потерян | Нельзя продолжить currentCard | Implementing с карточки 1; approval/PLAN/usage сохранены |
| Merge/post-gate упал | Внутренний stack готов, доска не `done` | `review`/`blocked`; card `succeeded` как evidence; branch/worktree сохранены; retry внешней попытки |
| `no-changes` | Пустой diff после stack | `blocked`, `done` нет, `submit`/`accept` не вызываются; card `succeeded` evidence |
| Cancel во время сессии | Сессия уже оплачена | Дождаться конца сессии; `appendUsage` через `updateCard` сохраняет `cancelled`; на следующем safe boundary не мержить |
| Cancel в `claimed`/`review` | Live-сессии нет (в review card `succeeded`) | `claimed` без `stack_run`/card — только board; review — tombstone `cancelled`; `stack_run` сохранён |
| Битая/чужая checkpoint | Чужой taskId/stackRun/version | `invalid_checkpoint`, `blocked`, reset |
| 8 карточек / transition limit | План 7–8 карточек упирается в 16 переходов | C5 dynamic budget 72 для 8 + absolute cap 128; тест 8 карточек и тест капкана |
| Две stack-карточки | Одна упала | Провал изолирован; вторая продолжает; exit 2 |

### 1.9. Риски

| Риск | Что может сломаться | Мера |
|---|---|---|
| Lost update `card.json` | approval/usage/cancel теряются | C1–C3: lock на весь RMW + probe `bothWin=0` |
| Lock-дедлок | Runner зависает на живой карточке | Ограниченное ожидание, понятная ошибка, не держать lock во время сессии |
| Cross-file окно card ↔ board | `running` без checkpoint или `blocked` с running card | Существующий порядок §8.1 + recovery; 2b закрывает staging-ветку |
| Двойной external merge | Retry мержит дважды | Worktree/branch и `mergeLock`; `done` только после post-gate; rollback-правила session-пути |
| Потеря worktree до merge | Нечего мержить | Lifecycle worktree до accept |
| Implement-цикл без выхода | Рост стоимости | Один card rework, один card plan rework, gateAttempt отдельно; второй предел → blocked |
| Cancel-гонка | Merge после отмены или `cancelled` перезаписан usage-записью | Safe boundary перед сессией/commit/merge + board read; append usage через updateCard без смены status |
| Q5-маршрутизация | assignee ломает architect/verifier; неизвестная модель недетерминирована | Маршрутизация только implementer; preflight до claim; knownModels = agents.models + options.model |
| Transition budget | 8 карточек падают на техническом лимите | dynamic budget + absolute cap; тесты C5/C13 |
| Потеря baseline | pre-existing failures считаются новыми | run-level baseline передаётся в runStackTask/финализатор; тест C10 |
| Auto-approval сломан retirement'ом | `questions=[]` не доходит до planning | C7 переводит continuation на `advance`; C11 таблица использований; тест в C7/C11/C13 |
| `no-changes`/skipped даёт done | Ослабление DoD | C10: stack no-changes → blocked; done только passed+post-gate |
| Staging-остатки в тестах | Ложная зелёная приёмка | C11 удаляет тесты 2a-останова, C13 сверяет §11 |
| Расширение в 2c | Незаметный cost-код | Явный non-goal; C13 проверяет отсутствие `appliedUsageKeys`/reconciliation |

### 1.10. Бюджет сложности

- Один generic lock-примитив; один per-card lock-файл; ноль новых таблиц и
  колонок `board.db`.
- Один card-specific implementing/verifying/closing цикл; ноль второго DAG.
- Один общий внешний финализатор для session/stack; ноль второй копии
  commit/merge/post-gate.
- Один набор optional-полей прогресса; ноль новых статусов доски.
- Один динамический transition budget с абсолютным cap; ноль нового состояния
  в `card.json` для него (вычисляется из `plan.json`).
- Одно явное изменение board-поведения — D1 (stack retry сохраняет attempt),
  потому что этого требует resume §8.2/§2.1; session не меняется.
- Ноль cost-кода: только существующий `appendUsage` и `costKnown=false`.
- Ноль изменений публичного контракта `runStack`/`run.json`.

### 1.11. Почему такой порядок

C1–C3 закрывают предусловие §15 до того, как появятся конкурентные writer'ы
(cancel/spec-ready/runner). C4 даёт durable-поля прогресса. C5–C7 собирают
implementing и убирают staging на fake executor, где lifecycle-ошибки дешевле.
C8 добавляет resume, C9 — отмену, C10 — внешний merge; без C8/C9 внешний путь
нельзя безопасно завершать. C11 удаляет мёртвый staging-код и тесты, C12
фиксирует правду в доках, C13 прогоняет полный набор и пишет evidence.
Зависимости линейны, циклов нет.

## 2. Карта зависимостей

| Карточка | Зависит от | Разблокирует |
|---|---|---|
| C1 lock-примитив | — | C2, C3 |
| C2 подключение lock | C1 | C3, C5, C9 |
| C3 cross-process probe | C2 | C13 |
| C4 card-поля | C2 | C5, C8 |
| C5 implementing | C4 | C6, C7, C8, C9, C10 |
| C6 hash guard | C5 | C10, C13 |
| C7 снятие staging | C5 | C8, C10, C11 |
| C8 resume | C4, C5, C7 | C10, C13 |
| C9 safe-boundary cancel | C2, C5 | C10, C13 |
| C10 внешний merge | C6, C7, C8, C9 | C11, C13 |
| C11 retirement staging | C7, C10 | C12, C13 |
| C12 docs | C5–C11 | C13 |
| C13 финальная верификация | C1–C12 | — |

Циклов нет. Все карточки последовательные.

---

## C1. Generic per-card lock и `withCardLock` (SPEC §15, §11.7)

**Status:** `[x] done — 2026-12-08`

**Type:** `exploratory`

**Files:** `src/v2/lock.ts`, `src/v2/card-checkpoint.ts`,
`src/__tests__/v2/lock.test.ts`, `src/__tests__/v2/card-checkpoint.test.ts`

**Зачем?** В 2a межпроцессный CAS не атомарен: два процесса с одним snapshot
могут оба пройти read → compare → rename (замер 30 раундов, `bothWin=16`,
`torn=0`). В 2b `cancel`, `spec-ready`, `retry` и runner пишут одну карточку из
разных процессов; без lock теряются approval/usage/cancel. §15.1 делает lock
обязательным предусловием, а не улучшением.

**Что?**

- Вынести из `lock.ts` переиспользуемый advisory lock:
  `acquireFileLock(file, owner, options)` с теми же гарантиями, что
  `run.lock`: payload пишется во временный файл и ставится hard-link'ом;
  захват stale — через `rename` (ровно один победитель); живой pid не
  вытесняется; release только владельцем.
- `acquireProjectLock` переводится на этот примитив без изменения пути
  `.deus/run.lock`, payload `{pid, runId, kind}`, `RunBusyError` и поведения
  `tookOverStale`.
- В `card-checkpoint`:
  - `cardLockPath(projectDir, stackRun, taskId)` →
    `.deus/runs/<stackRun>/<taskId>/card.lock`;
  - owner `{pid, runId, kind: "card", taskId, stackRun, acquiredAt}`;
  - `withCardLock(projectDir, stackRun, taskId, fn, options?)`:
    - берёт lock **до** чтения snapshot;
    - читает текущий snapshot (`readCard`);
    - если задан `options.expectedFileHash`, сравнивает его с текущим
      `fileHash`; расхождение → `CardConflictError`; `expectedFileHash ===
      undefined` означает «файла быть не должно»;
    - вызывает `fn(snapshot)`, держит lock на весь `fn`, снимает в `finally`;
    - `withCardLock` **не реентерабелен**: повторный захват тем же pid — ошибка
      busy, а не ожидание/успех;
  - ожидание ограничено: по умолчанию 5 c, poll 25 ms; **5 c относятся только
    к живому/читаемому owner**. Нечитаемый owner моложе grace (60 c) сразу
    даёт понятную busy-ошибку без 60-секундного ожидания; владелец старше
    grace забирается через `utimes`/mtime, один победитель;
  - ожидание реализуется **синхронно** через `Atomics.wait` (модуль
    `card-checkpoint` синхронный; async-API не вводится). Все call-site:
    `card-stack.persist`, `team.blockRunningCard`, `cli.cancelCardWithCas`,
    `spec-ready` — уже синхронные; они не должны оборачивать `withCardLock` в
    async;
  - по истечении ожидания — `CardCheckpointError` `invalid_checkpoint` с pid
    владельца;
  - неоднозначный owner — fail-closed, не overwrite.
- Lock-файл не в worktree и не в `board.db`; каталог карточки создаётся только
  при записи (read-only `--board` не создаёт `.deus`).
- `withCardLock` не держит lock во время `executor.run`, gate или git-операций.

**Как?**

1. Выделить `tryCreateLockFile`, `readLockOwner`, `stealLockFile`, `isAlive`
   в общий слой; сохранить существующие имена/ошибки `run.lock`.
2. Реализовать `withCardLock` с явным `finally`, проверкой
   `expectedFileHash` и без удержания lock между вызовами.
3. Добавить тесты stale/live/grace/конкурентного takeover, stale caller hash и
   отсутствия утечки lock после исключения.
4. Не подключать lock к остальным writer'ам в этой карточке — только API и
   unit-тесты.

**Зависимости:** нет.

**Деградация/откат:** если generic-рефакторинг `run.lock` даёт регрессию,
вернуть `acquireProjectLock` к прежней реализации, оставив `withCardLock`
отдельным; lock-файл можно удалить без миграций. Откат C1 безопасен: карточка
ещё не использует lock.

**Как проверить?**

```bash
node --import tsx --test src/__tests__/v2/lock.test.ts
node --import tsx --test src/__tests__/v2/card-checkpoint.test.ts
npm run typecheck
```

Тесты: мёртвый pid → takeover ровно одним из двух конкурентов; живой pid →
busy, файл не изменён; нечитаемый owner моложе grace → busy без 60-секундного
ожидания, старше grace → takeover (mtime задаётся через `utimes`); stale
`expectedFileHash` → `CardConflictError` под lock; release чужим pid не удаляет
lock; повторный вход в `withCardLock` тем же pid → busy; исключение внутри
`withCardLock` снимает lock; lock-файл лежит рядом с карточкой, не в worktree;
ожидание не превращается в бесконечный цикл.

**Definition of Done:** `withCardLock` экспортирован, покрыт тестами, принимает
`expectedFileHash`; поведение `run.lock` не изменилось (прежние тесты зелёные);
lock-файл не появляется у read-only путей; `npm run typecheck` — 0.

---

## C2. Подключить lock ко всем RMW `card.json`, CAS сохранить

**Status:** `[x] done — 2026-12-08`

**Type:** `exploratory`

**Files:** `src/v2/card-checkpoint.ts`, `src/v2/card-stack.ts`,
`src/v2/team.ts`, `src/v2/cli.ts`,
`src/__tests__/v2/card-checkpoint.test.ts`,
`src/__tests__/v2/card-stack.test.ts`, `src/__tests__/v2/cli-board.test.ts`

**Зачем?** API lock без подключения не защищает ни одного реального writer'а.
SPEC §15.2.1–15.2.3 требует, чтобы каждая RMW шла под lock, а CAS оставался
обязательным после lock. Вызывающий читает snapshot до lock, поэтому его hash
должен проверяться **внутри** lock: иначе второй процесс перечитает уже
изменённый файл и применит второе обновление.

**Что?**

- Добавить `updateCard(projectDir, stackRun, taskId, mutate, options?)`:
  1. `options.expectedFileHash` — hash snapshot, прочитанного вызывающим **до**
     lock; `undefined` означает «файла ещё нет»;
  2. под `withCardLock` выполняется re-read текущего snapshot;
  3. если `expectedFileHash` задан и не совпал с текущим `fileHash` →
     `CardConflictError` (вызывающий перечитывает/retry, не overwrite);
  4. если `expectedFileHash === undefined`, а файл уже существует → conflict;
  5. `mutate(current.card)`; `undefined` — записи нет;
  6. запись идёт с `expectFileHash: current.fileHash` (CAS по **текущему**
     snapshot после lock), а не по хешу вызывающего.
- `withCardLock` принимает тот же `expectedFileHash` и делает проверку до
  вызова `fn`; `updateCard` — тонкая обёртка над ним.
- Перевести на `updateCard`/`withCardLock`:
  - `initCard` (создание под lock, `expectedFileHash: undefined`; второй init —
    conflict);
  - `approveSpec` — **одна** секция `withCardLock` с pre-lock
    `expectedFileHash` (SPEC → confirm Status → hash → запись); **не**
    вызывается внутри `updateCard`, чтобы не было nested lock;
  - `card-stack.persist` и все прямые `writeCard` в `card-stack.ts`;
  - `team.blockRunningCard`, `team.markCardBlocked`;
  - `cli.cancelCardWithCas`, stack-путь `spec-ready`/`prepareStackSpecReady`.
- `appendSessionUsage` использует `updateCard`: re-read текущей карточки,
  append usage, `status` не меняется (в частности, `cancelled` сохраняется).
- `readCard` остаётся lock-free **только** для read-only отображения
  (`--board`, graph, recovery-чтение). Любой путь, который пишет, обязан
  использовать `updateCard`/`withCardLock`.
- CAS не удаляется и не подменяется lock: stale caller hash → conflict даже при
  свободном lock.
- Single-process поведение и байтовый формат (`2-space JSON + newline`) не
  меняются.

**Как?**

1. Сначала добавить `updateCard` и покрыть unit-тестами stale caller hash,
   absent-file и CAS-retention.
2. Затем механически заменить write-пути; каждый вызов — короткая секция.
3. Проверить, что `card-stack` не читает snapshot вне lock для последующей
   записи: caller hash и запись должны быть в одном `updateCard`.
4. Для `approveSpec` сохранить порядок «SPEC → hash → card» в одной секции
   `withCardLock`; тест на отсутствие double-lock.
5. Перечислить call-site в комментарии/таблице: `persist`, `initCard`,
   `approveSpec`, `appendSessionUsage`, `blockRunningCard`, `markCardBlocked`,
   `cancelCardWithCas`, `prepareStackSpecReady`.

**Зависимости:** C1.

**Деградация/откат:** при конфликте lock/CAS возвращать `invalid_checkpoint`/
`blocked`, не overwrite. Откат — вернуть прямые `writeCard` и оставить lock
неподключённым; формат карточки не меняется.

**Как проверить?**

```bash
node --import tsx --test src/__tests__/v2/card-checkpoint.test.ts
node --import tsx --test src/__tests__/v2/card-stack.test.ts
node --import tsx --test src/__tests__/v2/cli-board.test.ts
npm run typecheck
```

Тесты: вызывающий прочитал hash, другой writer обновил файл, затем
`updateCard(expectedFileHash)` → `CardConflictError`, файл не изменён; два
последовательных `updateCard` с одним pre-lock hash → применяется ровно одно
обновление; второй init при живом lock → ошибка, файл не перезаписан;
`approveSpec` под lock идемпотентен и не берёт lock дважды; cancel пишет
tombstone через lock; runner `blockRunningCard` не оставляет `card=running` при
board=blocked; append usage после cancel сохраняет `cancelled`; read-only
`--board` не создаёт `card.lock`.

**Definition of Done:** все write-пути `card.json` проходят через
`updateCard`/`withCardLock`; `updateCard` принимает и проверяет
`expectedFileHash`; CAS пишется по текущему snapshot; approveSpec — одна
lock-секция; grep не находит прямых `writeCard` вне `card-checkpoint.ts`;
CAS-тесты зелёные; single-process формат не изменился.

---

## C3. Cross-process probe: `bothWin=0`, `torn=0` (SPEC §11.7)

**Type:** `exploratory`

**Status:** [x] done — 2026-12-08

**Files:** `src/__tests__/v2/card-lock.test.ts` (новый),
`src/__tests__/v2/fixtures/card-lock-worker.ts` (новый helper для дочернего
процесса)

**Зачем?** Unit-тесты в одном процессе не доказывают межпроцессную
сериализацию. §11.7 требует повторить прежний 30-раундовый probe и получить
`bothWin=0`, `oneWin=1`, `torn=0`; без этого residual risk C3 остаётся
открытым.

**Что?**

- Тест запускает два дочерних процесса (`node --import tsx`), каждый читает
  общий стартовый snapshot **до** lock и передаёт его hash в
  `updateCard(..., { expectedFileHash })` вместе со своей мутацией
  (поле-маркер/`attempt`).
- 30 раундов: ровно один writer получает успех, второй — `CardConflictError`
  (или ограниченный lock-timeout); итоговое значение содержит **ровно одну**
  мутацию, а не сумму двух; `bothWin=0`, `oneWin=1`, `torn=0`; файл после
  каждого раунда валиден и парсится.
- Отдельные cross-process сценарии:
  - мёртвый pid в lock → takeover ровно одним процессом;
  - живой pid → второй получает busy, lock не отбирается;
  - нечитаемый owner → grace по mtime, затем безопасный takeover (тест
    старит файл через `utimes`, не спит 60 c);
  - конкурентный takeover → ровно один победитель;
  - stale caller hash → conflict, файл не изменён.
- Probe не создаёт paid-сессий и не трогает реальную доску; работает во
  временном каталоге теста.

**Как?**

1. Helper worker принимает путь карточки, pre-lock hash и payload; вызывает
   `updateCard(..., { expectedFileHash })`.
2. Родитель стартует оба процесса одновременно, собирает exit/JSON.
3. Проверяет инварианты и печатает сводку `{rounds, bothWin, oneWin, torn}`;
   отдельно проверяет, что финальное поле — одна мутация, не две.
4. Повторить прогон 3 раза для устойчивости.

**Зависимости:** C2.

**Деградация/откат:** если probe нестабилен из-за среды, тест не «ослабляется»
до одного процесса: фиксируется причина и карточка возвращается в работу.
Откат — удалить тест/helper, lock остаётся (C1/C2).

**Как проверить?**

```bash
node --import tsx --test src/__tests__/v2/card-lock.test.ts
```

Ожидание: `bothWin=0`, `oneWin=1` на каждый раунд, `torn=0`, ровно одна
мутация в итоговом значении, файл валиден после каждого раунда.

**Definition of Done:** cross-process probe воспроизводим, зелёный 3 прогона
подряд и доказывает ровно одно применение; stale/live/grace/конкурентный
takeover и stale caller hash покрыты; evidence приложен в C13.

---

## C4. Optional-поля прогресса карточки и 2a-совместимость

**Status:** [x] done — 2026-12-08

**Type:** `mechanical`

**Files:** `src/v2/card-checkpoint.ts`,
`src/__tests__/v2/card-checkpoint.test.ts`,
`src/__tests__/v2/card-stack.test.ts`

**Зачем?** Implementing-циклу нужны durable-поля `currentCard`, `cardRework`,
`cardPlanRework`, `gateAttempt`, `cardEscalated` и feedback. Часть уже есть в
`card.json`, часть — optional-поля 2b. Без валидации и сохранения unknown-полей
resume потеряет прогресс, а карточка 2a может перестать читаться.

**Что?**

- Подтвердить/добавить в `CardCheckpoint` optional-поля:
  `cardEscalated?: boolean`, `escalationFeedback?: string`,
  `verifiedPlanHash?: string`, `preCardFingerprint?: string`,
  `reworkFeedback?: string`, `gateFeedback?: string`, а также durable
  worktree-поля 2b: `worktreeBranch?: string`, `worktreeBaseCommit?: string`,
  `worktreeBaseBranch?: string`. Последние нужны внешнему финализатору после
  cross-run retry, когда `prepareWorkdir` уже не возвращает base.
- `currentCard` — целое 0..7; `cardRework`/`cardPlanRework` — 0..1;
  `gateAttempt` — целое ≥0; `cardEscalated` — boolean; worktree-поля — непустые
  строки, если заданы. Невалидные значения — `invalid_checkpoint`.
- `KNOWN_KEYS` дополняется, unknown-поля по-прежнему сохраняются при RMW.
- Валидация фаз/approval/plan не меняется: approval обязателен для
  `planning…closing`; `plan` — с `plan_review`; `succeeded` только с
  `closing`.
- `version` остаётся 1; карточка, записанная 2a, читается и продолжается без
  миграции.

**Как?**

1. Расширить типы и `validateCard`.
2. Добавить фикстуру 2a-карточки (все поля из §7.2, без 2b optional) и тест
   чтения/продолжения.
3. Проверить, что `appendUsage` и неизвестные ключи не теряются.

**Зависимости:** C2 (RMW уже под lock).

**Деградация/откат:** неизвестное/невалидное значение → `invalid_checkpoint`,
`blocked`, без paid-сессии. Откат — optional-поля игнорируются, карточка 2a
читается.

**Как проверить?**

```bash
node --import tsx --test src/__tests__/v2/card-checkpoint.test.ts
node --import tsx --test src/__tests__/v2/card-stack.test.ts
```

Тесты: границы `currentCard`/`cardRework`/`gateAttempt`; отрицательные значения
отвергаются; 2a-фикстура читается; unknown-поле переживает RMW; worktree-поля
переживают RMW и валидируются; approval/plan инварианты не ослаблены.

**Definition of Done:** поля типизированы и валидируются; 2a-совместимость
доказана фикстурой; `npm run typecheck` — 0.

---

## C5. Implementing/verifying/closing внутренних карточек

**Status:** [x] done — 2026-12-08 (rework 1: model routing)

**Type:** `exploratory`

**Files:** `src/v2/card-stack.ts`, `src/v2/team.ts`,
`src/v2/stack-card.ts` (новый),
`src/v2/stack.ts` (только импорты выделенных helper'ов),
`src/__tests__/v2/card-stack.test.ts`,
`src/__tests__/v2/team.test.ts`,
`src/__tests__/v2/stack.test.ts` (регрессия выделения)

**Зачем?** 2a останавливается на `phase=implementing` и не запускает
внутренние карточки. Нужен полный цикл implementer → gate → verifier → rework →
closing в одном worktree карточки доски, с теми же gate/verdict/closing
контрактами, что stack, и без параллелизма.

**Что?**

- После `plan_review pass` (C7) `dispatch` продолжает:
  `implementing → verifying → closing` до `status=succeeded`.
- **Transition budget (N1):** существующий `MAX_PHASE_TRANSITIONS = 16`
  меняется на абсолютный аварийный cap `128`
  (`src/v2/card-stack.ts`, рядом с `MAX_PHASE_TRANSITIONS`); добавляется
  `phaseTransitionBudget(cardCount) = Math.min(128, Math.max(16, 8 *
  cardCount + 8))`. Бюджет вычисляется из `plan.json.cards.length`: после
  `plan_review pass` `runCardStack` перечитывает `plan.json`, вычисляет бюджет
  и продолжает `dispatch` уже с ним; до принятого плана (discover/planning)
  `dispatch` работает с floor 16. Для 8 карточек это 72 перехода, для 1 — 16.
  Запас покрывает пофазные переходы, card rework и plan rework; абсолютный cap
  128 остаётся аварийным и по-прежнему ловит искусственный цикл
  (`phase transition limit exceeded`).
- Состояние в `card.json`: `currentCard`, `cardRework`, `cardPlanRework`,
  `gateAttempt`, `cardEscalated`, feedback/fingerprint/verifiedPlanHash.
  Счётчики независимы.
- Для каждой карточки плана последовательно, `currentCard = 0..N-1`:
  1. прочитать durable snapshot; новые hash-guard точки добавляет C6 (C5 от
     них не зависит и не вызывает helper C6);
  2. implementer-сессия: `buildStackImplementPrompt` с SPEC/PLAN/карточкой и
     feedback; `permissions: stackPermissions("implementer")`;
  3. `parseImplementerBlock` — **точно как stack**:
     - `defect === "spec"` → `blocked`;
     - `plan` / `needs-exploration` / `impossible` → один `cardPlanRework`
       (replan одной карточки → card review → pass/blocked); второй предел →
       `blocked`;
     - local block → `cardEscalated=true`, повтор на paid implementer
       (blocked уже эскалированной карточки — `failed`);
  4. runner gate (`runGate` + baseline): `gateAttempt` retry до
     `maxAttempts`; pending-состояние пишется до paid-вызова; fingerprint
     `requireChanges` — как в stack;
  5. verifier-сессия: `buildStackVerifierPrompt`, `parseVerdict`; `pass` →
     следующая карточка; `changes_requested`/`code` → один `cardRework` и
     повтор implement; `plan` → `cardPlanRework`; `spec`/`environment`/`blocked`
     → `blocked`;
  6. после последней карточки — `phase=closing`: `buildStackClosePrompt`,
     gate, `close-report.md`, `status=succeeded`, `phase=closing`.
- Q5-маршрутизация: `assignee`/`model` карточки доски влияют **только** на
  implementer-шаг; architect/planner/reviewer/verifier берут stack-профиль.
  При наличии `implementerLocal` mechanical-карточка без card-override идёт по
  stack-правилу на него; card `assignee`/`model` всегда перекрывает это и
  ведёт на paid implementer.
- **N4 source of truth моделей:** известные модели — это
  `options.agents[].model` (AgentRef из loadAgents/registry) плюс
  `options.model`; card `model` — только override, не источник известности.
  Effective implementer-модель резолвится как в `resolveTaskModel`:
  `modelExplicit` → `card.model` → модель stack implementer-агента →
  `options.model`; формат проверяется `assertModelRef`. Если `options.agents`
  задан, effective модель обязана входить в knownModels, а id ролей — в
  knownAgents; иначе `TeamError invalid_input` до claim. Тест использует
  явно неизвестное значение (например, `provider/unknown-model`) при заданном
  `options.agents`, поэтому результат детерминирован.
- `CardStackTask`/`CardStackOptions` расширяются `assignee?`/`model?`;
  `runStackTask` передаёт их из `BoardTask`.
- Availability preflight стека и effective implementer-модели выполняется в
  `runStackTask` **до `board.claim`**: проверить известность всех stack-ролей
  (`options.agents`) и effective implementer-модели (card `model` override или
  stack-профиль). Неизвестный агент/модель → `TeamError invalid_input`; board,
  worktree и `card.json` не мутируются, стоимость не появляется. Это
  availability preflight 2b, не cost-preflight 2c; `planTeamTasks` по-прежнему
  пропускает stack-карточки.
- Один worktree карточки доски; отдельный worktree на внутреннюю карточку не
  создаётся. Внутренние карточки не параллелятся.
- Артефакты card-уровня: `card-XX-<id>-diff.md`,
  `card-XX-<id>-verification.md`, `close-report.md` — в каталоге карточки.
- `CardStackResultStatus` получает `succeeded`; для `succeeded` результат несёт
  closing `gate` и session ids (для внешнего `submit`/evidence), не записывая
  их в `card.json`.
- `appendSessionUsage` идёт через `updateCard`: re-read, append usage,
  `status` не меняется — `cancelled`, выставленный во время сессии, остаётся
  `cancelled`, новые сессии/merge не запускаются.
- Внутренний `blocked` возвращает `CardStackResult` `blocked`; внешний merge не
  запускается.
- Общие чистые helper'ы (fingerprint, diff, artifact writers, card routing)
  вынести из `stack.ts` в `stack-card.ts` и импортировать в обоих путях; сам
  `runStack`/`run.json` не переписывать.

**Как?**

1. Выделить helper'ы с регрессионными тестами `stack.test.ts`.
2. Реализовать `runImplementing`, `runVerifying`, `runClosing` в
   `card-stack.ts` по фазам, с `updateCard`-записями.
3. На каждом шаге писать durable-состояние до paid-вызова; после сессии —
   append usage через `updateCard`.
4. Проверить sequential-порядок вызовов fake executor.
5. Добавить preflight в `runStackTask` до claim и тест на отсутствие мутаций.

**Зависимости:** C4.

**Деградация/откат:** при любом превышении лимитов/невалидном вердикте —
`blocked`, без merge; resume по checkpoint. Откат — вернуть `plan_accepted`
(совместимо с C7), код implementing не подключён.

**Как проверить?**

```bash
node --import tsx --test src/__tests__/v2/card-stack.test.ts
node --import tsx --test src/__tests__/v2/team.test.ts
node --import tsx --test src/__tests__/v2/stack.test.ts
npm run typecheck
```

Тесты: fake executor проходит implement/verify/close для 1, 2 и **8**
карточек (8-карточный план доходит до `succeeded`, `phase transition limit
exceeded` не возникает); отдельный unit-тест `dispatch` с искусственным
always-advance callback и инъектированным бюджетом 3 доказывает, что аварийный
cap всё ещё срабатывает; `phaseTransitionBudget` проверяется на 1/8 карточках
(16/72); порядок строго последовательный; отдельный worktree не создаётся;
gate retry увеличивает `gateAttempt`; card rework ровно один, второй →
blocked; plan rework ровно один для `plan`/`needs-exploration`/`impossible`,
`spec` сразу blocked; escalation с local → paid; `assignee/model` меняют только
implementer; verifier получает stack-модель; неизвестный агент/модель
(`provider/unknown-model` при заданном `options.agents`) → ошибка до claim,
board/worktree/card не изменены; `succeeded` только при `phase=closing`;
cancel во время сессии → usage добавлен, card `cancelled`.

**Definition of Done:** полный внутренний цикл проходит на fake executor для
1–8 карточек без срабатывания transition limit; аварийный cap 128 и floor 16
проверены тестами; defect-маршрут совпадает со stack; Q5-preflight стоит до
claim, source of truth моделей — `options.agents`+`options.model`, и не мутирует
board/worktree; контракты gate/verdict/closing не ослаблены; нет параллельных
внутренних сессий; `npm run typecheck` — 0, точечные тесты зелёные.

---

## C6. Hash guard внутренних сессий и входа во внешний путь

**Status:** [x] done — 2026-12-08

**Type:** `mechanical`

**Files:** `src/v2/card-stack.ts`, `src/v2/team.ts`,
`src/__tests__/v2/card-stack.test.ts`, `src/__tests__/v2/team.test.ts`

**Зачем?** 2a проверяет SPEC/PLAN только до planning/plan_review. В 2b
изменённый после approval контракт не должен запускать paid-сессию и не должен
пропускать stack-карточку во внешний путь. Сам внешний `commitWorktree`/
`mergeBranch` появляется только в C10, поэтому C6 закрывает реально
существующие точки: сессии и вход в `case "succeeded"`.

**Что?**

- Helper `assertCardDocumentsUnchanged(card, cardDir)`:
  - читает точные байты `SPEC.md`;
  - читает пару `PLAN.md` + `plan.json` так же, как `readPlanPair`:
    `plan.json` валиден по `StackPlan`, `renderStackPlanMarkdown(plan) ===
    PLAN.md`, hash markdown совпадает с `card.plan.hash`;
  - сверяет `card.spec.hash`, `card.approval.hash`, `card.plan.hash`;
  - mismatch → `CardCheckpointError("invalid_checkpoint",
    "SPEC.md changed after approval; restore it or reset the stack")`
    (аналогично PLAN/plan.json).
- Обёртка `guardCardDocuments` в `card-stack.ts` для единообразного
  `blocked` и сообщения; helper экспортируется для C10.
- Вызовы в C6:
  - перед каждой implementer-сессией;
  - перед каждой verifier-сессией;
  - перед closing-сессией;
  - в `team.ts` при входе в `case "succeeded"` — **до** вызова внешнего
    финализатора C10 (которого в C6 ещё нет); mismatch → card
    `succeeded → blocked`, board `blocked`, внешний путь не вызывается.
- Mismatch: `card.status=blocked`, board `blocked`, новая сессия/внешний путь
  не запускаются. `retry` после восстановления байтов продолжает; иначе reset.
- C6 **не** требует и не тестирует `commitWorktree`/`mergeBranch`: для stack
  этих вызовов до C10 не существует. Точки перед commit/merge закреплены в
  C10, куда helper экспортирован.
- Approval по-прежнему меняет только строку `Status:` и хэширует утверждённые
  байты; guard не ослабляет существующие точки planning/plan_review.

**Как?**

1. Реализовать helper рядом с `readApprovedSpec`/`readPlanPair` и экспортировать
   его/обёртку для C10.
2. Вставить вызовы непосредственно перед `executor.run` для implementer,
   verifier, closing.
3. В `runStackTask` поставить guard в `case "succeeded"` до внешнего
   финализатора.
4. Убедиться, что `flow=session` hash guard не применяет.

**Зависимости:** C5.

**Деградация/откат:** mismatch — fail-closed; откат — убрать новые точки
вызова, оставив 2a-точки. C10 без C6 не начинается.

**Как проверить?**

```bash
node --import tsx --test src/__tests__/v2/card-stack.test.ts
node --import tsx --test src/__tests__/v2/team.test.ts
```

Тесты: правка SPEC после approval → implementer не вызван, card `blocked`;
правка PLAN перед verifier → verifier не вызван; подмена `plan.json` при
совпадающем `PLAN.md` → verifier не вызван, `blocked`; `card.status=succeeded`
с изменённым SPEC/PLAN → card `blocked`, board `blocked`, внешний финализатор
не вызван; восстановление байтов → retry продолжает; session-карточка не
затронута.

**Definition of Done:** helper и обёртка реализованы и экспортированы; guard
стоит перед implementer/verifier/closing и на входе в `case "succeeded"`;
mismatch не создаёт сессию и не запускает внешний путь; тесты
`card-stack.test.ts`/`team.test.ts` зелёные; C6 не содержит требований о
`commitWorktree`/`mergeBranch`.

---

## C7. Снять staging-останов: `plan_review pass` продолжает implementing

**Status:** `[x] done — 2026-12-08`

**Type:** `mechanical`

**Files:** `src/v2/card-stack.ts`, `src/v2/team.ts`,
`src/__tests__/v2/card-stack.test.ts`, `src/__tests__/v2/team.test.ts`

**Зачем?** 2a пишет `phase=implementing, status=blocked` и блокирует доску
(`plan accepted; implementing is stage 2b`). SPEC §3.5.9 требует заменить это
реальным продолжением в том же прогоне; `blocked` implement-фазы остаётся
честным `blocked` только для `retry`.

**Что?**

- `plan_review pass` пишет **одной записью** `phase=implementing`,
  `status=running`, `plan` и сразу переходит к implementing в том же
  `runCardStack` (через `dispatch`), без возврата `plan_accepted`.
- Отдельно заменить **не-staging** использование `plan_accepted`:
  `finalizeDiscover` при auto-approval теперь возвращает `PhaseOutcome`
  `{ advance: approved }`; `runDiscover` пробрасывает его как advance, а
  `dispatch` продолжает цикл (не через `CardStackResult`). Это сохраняет
  S2/§11.2:
  `flow=stack` + `questions=[]` доходит до planning и implementing в том же
  прогоне.
- Доска остаётся `running`; `board.block` из `plan_accepted`-ветки удаляется.
- Recovery `recoverStackTasks`: ветка «`implementing` → staging/blocked»
  заменяется обычной recovery-семантикой для незавершённой фазы: runner-owned
  `running` с валидным card → `blocked` с причиной «previous run did not finish
  the card; retry to resume», а не staging. Валидный `blocked` card не
  трогается.
- `blocked` после реального gate/verifier/implement-предела сохраняется и
  ведёт к `retry`.
- `flow=session` и session-recovery не меняются.

**Как?**

1. Изменить запись pass в `runPlanReview`.
2. Удалить ранний `return plan_accepted` для implementing/verifying/closing.
3. Заменить auto-approval-возврат `finalizeDiscover` на `advance`/прямое
   продолжение; не удалять сам auto-approval.
4. Обновить recovery-ветку и сообщения.
5. Добавить тест «`flow=stack`, `questions=[]` → implementing в том же
   прогоне» и тест recovery: running implementing card → blocked с retry-
   сообщением, без staging.

**Зависимости:** C5.

**Деградация/откат:** если implementing не готов, карточка блокируется
честной ошибкой, а не staging. Откат — вернуть staging-запись (нежелательно,
противоречит §3.5.9).

**Как проверить?**

```bash
node --import tsx --test src/__tests__/v2/card-stack.test.ts
node --import tsx --test src/__tests__/v2/team.test.ts
```

Тесты: после pass доска `running`, card `implementing/running`; в том же прогоне
вызван implementer; auto-approval (`questions=[]`) доходит до implementing в
том же прогоне; нет `task/blocked` события до реальной ошибки; recovery
running implementing → blocked/retry, не staging.

**Definition of Done:** staging-останов отсутствует в поведении; pass и
auto-approval продолжают implementing; recovery не маскирует незавершённую
фазу под staging.

---

## C8. Resume: worktree/attempt, `currentCard` и карточка 1

**Type:** `exploratory`

**Files:** `src/v2/team.ts`, `src/v2/card-stack.ts`, `src/v2/card-checkpoint.ts`
(worktree-поля), `src/v2/board.ts` (stack-ветка `retry`),
`src/__tests__/v2/team.test.ts`, `src/__tests__/v2/board.test.ts`,
`src/__tests__/v2/card-checkpoint.test.ts`

**Зачем?** SPEC §11.3 `(2b)` требует два пути: продолжить с `currentCard` при
живом worktree и начать implementing с карточки 1 при потерянном worktree/
другом attempt, сохранив approval/PLAN/ledger. Сейчас `prepareWorkdir` падает
на существующем каталоге, а `runStackTask` теряет branch/base при крэше.

**Что?**

- Worktree lifecycle (M4): stack-worktree **не удаляется** в `finally` на
  `blocked`/`failed`/`interrupted`/`cancelled`/merge-провале. Удаление — только
  после `accept` или по `keepWorktrees`; merge-провал сохраняет worktree и
  branch как evidence.
- Durable worktree-поля: при создании/повторном использовании worktree
  записать в `card.json` optional-поля `worktree`, `worktreeBranch`,
  `worktreeBaseCommit`, `worktreeBaseBranch` (C4). Финализатор C10 использует их
  после cross-run retry, когда `prepareWorkdir` уже не возвращает base.
- Перед созданием worktree прочитать `card.json` (read-only) после claim, до
  первой сессии; выбрать:
  - **reuse:** `card.worktree` существует, лежит внутри
    `.deus/worktrees` проекта, является git worktree, `card.attempt` совпадает
    с attempt, для которого создан worktree (`t-<taskId>-a<attempt>-…`);
    worktree/branch/base не пересоздаются;
  - **new:** worktree отсутствует/чужой/attempt другой → создать новый
    worktree, `currentCard=0`, `cardRework=0`, `cardPlanRework=0`,
    `gateAttempt=0`, `cardEscalated=false`, обновить `card.worktree`/`attempt`/
    `worktreeBranch`/`worktreeBaseCommit`/`worktreeBaseBranch`;
    approval/PLAN/usage сохранить.
- Same-run: `--resume` того же run продолжает с `currentCard`, если worktree
  жив; иначе — с карточки 1.
- Cross-run: новый `runId` использует `task.stackRun`, не создаёт второй
  `card.json`; правило worktree/attempt то же. Branch/base берутся из durable
  полей, а не из нового `prepareWorkdir`.
- `status=succeeded` + worktree/attempt совпадает → сразу внешний commit/merge;
  иначе — implementing с карточки 1 (SPEC §8.2).
- Ledger append-only: resume не переписывает `usageKey` и не добавляет запись
  без новой сессии.
- **D1 (явное решение, не новый scope):** stack-ветка `Board.retry`
  сохраняет attempt (`+0`), session-ветка по-прежнему `+1`; `reclaim`/`rework`
  дают новую попытку (`+1`). Это приводит код к SPEC §2.1 («retry сохраняет
  attempt») и делает правило «attempt другой» достижимым только при реальной
  новой попытке. D1 подтверждён тестами: session retry `+1`, stack retry
  `+0`, reclaim/rework `+1`; отдельного cost/board-scope не добавляет.
- Recovery 2a (missing-card/битый/чужой) сохраняется.

**Как?**

1. Добавить `prepareOrReuseWorkdir`/ветку в `team.ts`; не менять
   `prepareWorkdir` для session-пути.
2. Прочитать card до создания worktree; запись worktree-полей — через
   `updateCard`.
3. Реализовать сброс card-прогресса при новом worktree, не трогая
   approval/PLAN/usage.
4. Убрать безусловный `removeWorkdir` в stack-`finally`; оставить cleanup
   только на accept/keepWorktrees.
5. Проверить оба resume-пути и lifecycle тестами с fake executor/fake git.

**Зависимости:** C4, C5, C7.

**Деградация/откат:** потерянный worktree → карточка 1, повторная реализация
видна в ledger; битый/чужой card → `invalid_checkpoint`, reset. Откат — всегда
создавать новый worktree (теряется currentCard, но безопасно) и вернуть
`finally`-удаление (потеря evidence, не рекомендуется).

**Как проверить?**

```bash
node --import tsx --test src/__tests__/v2/team.test.ts
node --import tsx --test src/__tests__/v2/board.test.ts
node --import tsx --test src/__tests__/v2/card-checkpoint.test.ts
```

Тесты: same-run resume с живым worktree → первый вызов implementer для
`currentCard`, не для карточки 0; worktree удалён → первый вызов для карточки 0,
approval/PLAN/usage сохранены; другой attempt → карточка 1; stack `retry`
сохраняет attempt, session `retry` увеличивает; reclaimed/reworked → +1;
cross-run новый run не создаёт второй card и второй attach, branch/base берутся
из card; ledger не дублируется; `succeeded` + живой worktree → сразу
commit/merge, без новых implement-сессий; blocked/failed/interrupted/cancelled
оставляют worktree; accept удаляет.

**Definition of Done:** оба resume-пути зелёные; worktree не пересоздаётся при
совпадении и не удаляется на неуспешных путях; branch/base durable; D1
подтверждён тестами; approval/PLAN/ledger сохраняются; session-путь не
изменился.

**Status:** `[x] done — 2026-12-08` (accept-удаление worktree — C10)

---

## C9. Safe-boundary cancel в `claimed/running/review`

**Type:** `mechanical`

**Files:** `src/v2/cli.ts`, `src/v2/team.ts`, `src/v2/card-stack.ts`,
`src/__tests__/v2/cli-board.test.ts`, `src/__tests__/v2/team.test.ts`

**Зачем?** Сейчас CLI запрещает cancel stack-карточки в `claimed/running/
review`, а runner не проверяет отмену. SPEC §3.5.6 и §11.3 `(2b)` требуют
safe-boundary cancel: новые сессии/merge не запускаются, `card.status=cancelled`,
`stack_run` сохраняется, resume запрещён.

**Что?**

- CLI `--board-task cancel` для stack-карточки:
  - `backlog/blocked/awaiting_spec` — как раньше;
  - `claimed` + `stack_run=NULL` и/или `card.json` отсутствует — **только**
    board cancel, без tombstone: checkpoint ещё не создан, `flow=stack` +
    `stack_run=NULL` + `card.json` запрещено §6.4;
  - `claimed` + `stack_run` set + card существует — tombstone
    `card.status=cancelled` через lock/CAS;
  - `review` — tombstone **переводит `succeeded` в `cancelled`** (SPEC S7.5,
    §6.3: `review → cancel` → card cancelled); evidence успеха дублируется в
    событие/артефакт, `stack_run` сохраняется;
  - `running` — разрешить только владельцу claim или лиду (`board.cancel`
    уже проверяет owner/claimToken); после `board.cancel` писать tombstone
    через lock/CAS; при конфликте — один re-read, затем warning, board уже
    cancelled;
  - уже `cancelled` не перезаписывается; `running`/`blocked` не возвращаются
    после tombstone.
- Runner safe boundary: перед каждой implementer/verifier/closing-сессией,
  перед `commitWorktree`, перед `mergeBranch` читает `board.getTask`; если
  `cancelled` или `signal.aborted` — возвращает `cancelled`/`skipped`, не
  создаёт сессию, не коммитит, не мержит.
- Если отмена пришла во время paid-сессии: сессия завершается (прервать
  нельзя), `appendSessionUsage` через `updateCard` добавляет usage, сохраняя
  `status=cancelled`; затем runner на следующем boundary не мержит.
- `flow=session` cancel не меняется.

**Как?**

1. Снять общий запрет для stack в CLI; оставить проверку owner/lead.
2. `cancelCardWithCas` вызывать под `withCardLock` (C2) с pre-lock hash.
3. Добавить `assertNotCancelled` в `card-stack`/`team` в четырёх точках.
4. Тесты: cancel до сессии, во время сессии, в `claimed` (два варианта), в
   `review`.

**Зависимости:** C2, C5.

**Деградация/откат:** если запись tombstone не удалась, board всё равно
cancelled, warning в выводе; runner не мержит. Откат — вернуть CLI-запрет
(нежелательно, противоречит §3.5.6).

**Как проверить?**

```bash
node --import tsx --test src/__tests__/v2/cli-board.test.ts
node --import tsx --test src/__tests__/v2/team.test.ts
```

Тесты: cancel running owner/lead → board/card cancelled, `stack_run` сохранён,
новых сессий нет; cancel non-owner без token → owner-ошибка; cancel во время
сессии → usage добавлен, card `cancelled`, следующий шаг не запускается, merge
не вызван; cancel `claimed` без `stack_run`/card → board cancelled, tombstone
не создаётся и `.deus` не получает card; cancel `claimed` с card → tombstone;
**cancel `review`:** до cancel `close-report.md` существует; после tombstone
board `cancelled`, card `cancelled`, `stack_run` сохранён, `close-report.md`
существует и байт-идентичен (evidence успеха не удалён), resume запрещён;
повторный cancel не перезаписывает.

**Definition of Done:** cancel разрешён в трёх статусах по правилам SPEC;
review-cancel даёт `card=cancelled`, а не `succeeded`, и сохраняет
`close-report.md` как evidence; claimed без checkpoint не создаёт tombstone;
runner не создаёт сессий/merge после отмены; `stack_run` сохранён; session-путь
не изменён.

**Status:** `[x] done — 2026-12-08`

---

## C10. Внешний commit/merge/post-gate/submit/accept для stack-карточки

**Type:** `exploratory`

**Files:** `src/v2/team.ts`, `src/v2/card-stack.ts`,
`src/__tests__/v2/team.test.ts`

**Зачем?** Внутренний stack доводит карточку до `succeeded`, но не возвращает
работу на доску. SPEC §3.5.7 и §11.4 `(2b)` требуют прежний внешний путь:
commit, merge, post-merge gate, `submit`, `accept`; `done` только после gate;
worktree — до accept; провал одной stack-карточки не валит соседнюю.

**Что?**

- Вынести из `runTask` общий финализатор `completeExternalTask`, который
  делает:
  - gate/evidence уже готовы для stack (внутренний gate) — не дублировать
    paid-шаг;
  - **hash guard перед внешним путём:** непосредственно перед
    `commitWorktree` и непосредственно перед `mergeBranch` вызвать
    `assertCardDocumentsUnchanged`/`guardCardDocuments` (helper экспортирован
    из C6) для SPEC, PLAN.md и plan.json. Mismatch → card `blocked`, board
    `blocked`, `commitWorktree`/`mergeBranch` не запускаются; guard стоит
    после любых долгих операций, чтобы ловить правку в окне;
  - `commitWorktree`, `mergeBranch` под `mergeLock` с теми же rollback-
    правилами, что session-путь (`ORIG_HEAD` не используется как source of
    truth; rollback только своего merge);
  - post-merge gate (`gateAtHead`) получает **тот же run baseline**, что
    session-путь: `runTask(task, deps, baseline)` уже имеет `baselineBox`;
    `runStackTask` получает его третьим аргументом и передаёт в
    `completeExternalTask`; финализатор вызывает `gateAtHead(deps, baseline)`,
    а не `undefined`. Baseline — run-level `baselineBox.value`, вычисленный до
    выбора задач; `Deps` не получает второго baseline;
  - `board.submit(verification passed/failed)`, `board.accept` только при
    `verification.status=passed` **и** post-merge gate `passed`;
  - `done` только после post-merge gate `passed`; `skipped` никогда не даёт
    `done`;
  - merge/post-gate fail → `review`/`blocked`, card остаётся `succeeded`
    evidence; `retry` — новая внешняя попытка по C8;
  - удаление worktree/branch только после accept (или `keepWorktrees`/
    evidence-правило); на любом провале worktree/branch сохраняются.
- `no-changes` для stack — отдельное правило, не session-parity: финализатор
  не делает `submit(skipped)`+`accept`; он ставит board `blocked` с причиной
  «stack produced no changes; a human must retry or reset», card остаётся
  `succeeded`, `done` не ставится. Тест обязателен.
- `runStackTask` при `card.status=succeeded` вызывает финализатор; stack-
  `finally` больше не удаляет worktree (C8), cleanup — только после accept.
- Финализатор использует durable `worktreeBranch`/`worktreeBaseCommit`/
  `worktreeBaseBranch` из card (C4/C8), а не только объект `prepareWorkdir`.
  Если branch/baseCommit/baseBranch отсутствуют или не соответствуют
  worktree, — `blocked`, merge не запускается (без угадывания).
- Hash guard — обязательное условие C10, не опция: C10 зависит от C6 и не
  начинает commit/merge без успешной проверки SPEC/PLAN.md/plan.json. C6
  проверяет вход в `case "succeeded"`; C10 повторяет проверку непосредственно
  перед commit и merge.
- Изоляция: ошибка одной stack-карточки → её `blocked`, вторая продолжает;
  team exit 2; `team.json` отражает обе.
- Внутренний stack сам не вызывает commit/merge/accept.

**Как?**

1. Вынести финализатор без изменения поведения session-пути; прогнать
   существующие team-тесты.
2. Подключить stack-ветку после `succeeded` с durable branch/base.
3. Проверить hash guard перед commit/merge, `done`/`review`/`blocked`,
   no-changes и rollback на fake git.
4. Тест двух stack-карточек: одна падает внутренне, вторая доходит до `done`.

**Зависимости:** C6, C7, C8, C9.

**Деградация/откат:** merge fail → evidence сохраняется, `done` не ставится;
no-changes → `blocked`, `done` не ставится; rollback только своего merge.
Откат — stack-карточка остаётся `succeeded` на доске `running`/`blocked` (как
2b-пауза), session-путь не затронут.

**Как проверить?**

```bash
node --import tsx --test src/__tests__/v2/team.test.ts
npm run typecheck
```

Тесты: fake full path stack → `done`, `verification.status=passed`, worktree
удалён после accept; post-gate fail → merge откатан (если создан этим run),
board `blocked`, card `succeeded`, worktree сохранён; merge fail → board
`review`/`blocked`, `done` нет, branch/worktree сохранены; **baseline:** check,
падавший до run и падающий после merge, не считается новым (baseline
передан), а новый падающий check блокирует; **hash guard перед merge:**
подмена SPEC, PLAN.md или plan.json после `succeeded` → `commitWorktree` и
`mergeBranch` не вызваны, card/board `blocked`; `no-changes` → board
`blocked`, `done` нет, `submit`/`accept` не вызываются; две stack-карточки —
упавшая `blocked`, успешная `done`, exit 2, `team.json` обе; внутренний stack
не вызывает `commitWorktree`/`mergeBranch` напрямую.

**Definition of Done:** внешний путь stack-карточки идентичен session по
гарантиям, включая тот же run baseline; hash guard вызывается перед
`commitWorktree` и `mergeBranch`, mismatch блокирует без commit/merge;
`done` только при `verification.status=passed` и post-merge gate; no-changes
не даёт `done`; worktree до accept; изоляция провала доказана; session-
регрессия зелёная.

**Status:** `[x] done — 2026-12-08`

---

## C11. Retirement staging-кода, сообщений и тестов 2a

**Type:** `mechanical`

**Files:** `src/v2/card-stack.ts`, `src/v2/team.ts`,
`src/__tests__/v2/team.test.ts`, `src/__tests__/v2/card-stack.test.ts`

**Зачем?** После C7/C10 staging-ветка мертва, но её типы, сообщения и тесты
(`stagingCardExtra`, «C9 stops at implementing/blocked staging», recovery-
нормализация) продолжают фиксировать ложную правду 2a. SPEC §3.5.9 требует
удалить ветку/сообщение/recovery-нормализацию; мёртвый код и тесты мешают
приёмке 2b.

**Что?** Точная таблица замен (все использования `plan_accepted`):

| Место | Сейчас | После |
|---|---|---|
| `card-stack.finalizeDiscover` auto-approval | возвращает `result("plan_accepted", approved.card)` при `phase=planning` | C7: возвращает `PhaseOutcome` `{ advance: approved }`; `dispatch` продолжает цикл; auto-approval и planning в том же прогоне сохранены |
| `card-stack.dispatch`, ветка discover | `discovered.status === "plan_accepted" && phase === "planning"` → `continue` | C7: обычный `advance`, без специального status |
| `card-stack.dispatch`, ветка implementing/verifying/closing | `return result("plan_accepted", card)` (staging) | C7: продолжает implementing/verifying/closing |
| `team.runStackTask`, switch `case "plan_accepted"` | `board.block("plan accepted; implementing is stage 2b")` | C11: ветка удалена; никакого block из staging |
| `CardStackResultStatus` | включает `plan_accepted` | C11: удалён; остаются `awaiting_spec/blocked/failed/interrupted/cancelled/succeeded` |

- Удалить recovery-ветку staging `implementing → blocked`; оставить обычную
  recovery-семантику C7.
- **N1:** не удалять аварийный transition cap. `MAX_PHASE_TRANSITIONS = 128`
  и `phaseTransitionBudget(cardCount)` живут в C5; C11 только убирает staging-
  ветки и `plan_accepted`, не трогая `dispatch`-лимит. Grep/тест не должен
  находить безусловный `16` как единственный лимит.
- Удалить/переписать тесты, которые ожидали staging: `stagingCardExtra`, C9
  staging, recovery staging; заменить 2b-сценариями (полный путь, auto-approval
  до implementing, resume, cancel, external merge).
- Убрать комментарии «2b заменит»/«staging 2a» из кода.
- Не менять поведение, уже реализованное C7/C10; это чистка и синхронизация
  тестов.

**Как?**

1. `grep` по `plan_accepted`, `stage 2b`, `staging` в `src/v2` и тестах.
2. По таблице убедиться, что auto-approval уже переведён на `advance` в C7;
   удалить оставшийся status/ветки.
3. Переписать затронутые тесты на 2b-ожидания, включая «auto-approval доходит
   до implementing в том же прогоне».
4. Полный прогон затронутых наборов.

**Зависимости:** C7, C10.

**Деградация/откат:** если удаление типа задевает публичный контракт, оставить
тип, но убрать ветку/сообщение; поведение важнее формы. Откат — вернуть
staging (противоречит §3.5.9, не рекомендуется).

**Как проверить?**

```bash
grep -rn "plan accepted; implementing is stage 2b\|plan_accepted\|staging 2a" src/v2 src/__tests__/v2
node --import tsx --test src/__tests__/v2/team.test.ts
node --import tsx --test src/__tests__/v2/card-stack.test.ts
npm run typecheck
```

Ожидание: grep пуст (кроме исторических комментариев, если явно оставлены);
тест auto-approval (`questions=[]`) → planning и implementer в том же прогоне;
тесты 2b зелёные; typecheck 0.

**Definition of Done:** staging-код/сообщения/тесты удалены или переписаны; все
использования `plan_accepted` закрыты таблицей; auto-approval не сломан;
аварийный transition cap и динамический бюджет сохранены; нет мёртвых веток;
typecheck и затронутые тесты зелёные.

**Status:** `[x] done — 2026-12-08`

---

## C12. Документация и инварианты 2b

**Type:** `mechanical`

**Files:** `src/v2/README.md`, `SYSTEM_INVARIANTS.md`, `README.md` (если
упоминает staging), `src/v2/cli.ts` (help-текст cancel)

**Зачем?** Текст 2a («staging, implementing не запускается») становится ложью.
SPEC §3.5.12 требует обновить C16, README и CLI help там, где это произошло;
финальный C16/live smoke остаются 2c.

**Что?**

- `src/v2/README.md`:
  - заменить staging-абзац описанием implementing/verifying/closing,
    per-card lock, hash guard, resume, cancel, внешнего merge;
  - обновить «Ограничения текущего среза»: 2b-поведение, live flow всё ещё
    выключен, cost reconciliation — 2c;
  - таблица файлов: `card-stack` — 2b phase, при наличии `stack-card`.
- `SYSTEM_INVARIANTS.md` C16:
  - добавить правила 2b: card lock+CAS, implementing-цикл, Q5-маршрутизация,
    hash guard, resume (D1: stack-retry сохраняет attempt), safe-boundary
    cancel (review → card cancelled), external merge, worktree lifecycle
    (branch/base durable, no-changes → blocked);
  - явно сохранить: cost 2c, live flow off, gate/merge/accept не ослаблены;
  - не обещать `appliedUsageKeys`, reconciliation, per-agent budget, live
    smoke.
- CLI help: cancel stack-карточки в `claimed/running/review` по правилам
  owner/lead; `running` — safe boundary.
- Корневой `README.md` — только если содержит утверждение о staging.
- Никаких новых обещаний 2c; исторические 2a-формулировки заменяются, а не
  дублируются.

**Как?**

1. Пройти по grep `staging`, `stage 2b`, `implementing is`, `2a` в доках.
2. Обновить разделы; проверить, что C16 не противоречит §3.5/§15.
3. Сверить help с фактическим поведением CLI.

**Зависимости:** C5–C11.

**Деградация/откат:** если факт не изменился, доки не трогать; при сомнении
оставить формулировку 2a и зафиксировать вопрос. Откат — вернуть прежний
текст (не рекомендуется после C7).

**Как проверить?**

```bash
grep -rn "staging 2a\|plan accepted; implementing is stage 2b\|implementing не запускается" src/v2/README.md SYSTEM_INVARIANTS.md README.md
grep -n "C16" -A 80 SYSTEM_INVARIANTS.md
```

Ожидание: нет утверждений, что implementing не запускается; C16 описывает 2b и
не обещает 2c; help соответствует CLI.

**Definition of Done:** README/C16/help описывают 2b-правду; нет обещаний 2c;
gate/merge/accept явно не ослаблены.

**Status:** `[x] done — 2026-12-08`

---

## C13. Финальная верификация 2b и evidence

**Type:** `mechanical`

**Files:** `.context/code-verification-report-board-phase2b.md` (новый; только
отчёт, без правок кода)

**Status:** `[x] done — 2026-12-08`

**Зачем?** Без verify нет «готово». Нужно прогнать полный набор, e2e на fake
executor, сверить §11 `(2b)` и §11.7, зафиксировать evidence и явно оставить
2c.

**Что?**

- Прогнать:
  - `npm run typecheck`;
  - `npm test` (полный набор);
  - `git diff --check`;
  - точечные наборы C1–C12.
- E2E на fake executor (без live/paid):
  - stack-карточка: discover → auto-approval → planning → plan_review →
    implementing → verifying → closing → внешний commit/merge/post-gate →
    submit → accept → `done`; staging-останова нет;
  - **8-карточный** fake-план: полный implementing/verifying/closing без
    `phase transition limit exceeded`; отдельный тест аварийного cap на
    искусственном always-advance цикле;
  - awaiting_spec → `spec-ready` → resume;
  - resume same-run/currentCard и потерянный worktree/карточка 1; blocked/
    failed оставляют worktree и branch, accept удаляет;
  - cancel в `running` до сессии и **во время сессии**: fake executor с
    `deferred`-hook «сессия зависла»; порядок `start session → cancel →
    release → assert usage/cancelled/no merge`; cancel в `claimed` без card
    (board-only) и с card (tombstone), cancel в `review` (card cancelled);
  - hash mismatch перед implement/merge → blocked, merge не вызван; подмена
    `plan.json` → blocked;
  - `no-changes` → board `blocked`, `done` нет;
  - auto-approval (`questions=[]`) → implementing в том же прогоне;
  - две stack-карточки: одна blocked, одна done, exit 2, `team.json` обе;
  - `flow=session` регрессия: `stack_run`/`card.json` не появляются;
  - live-CLI `--board-flow stack|stack_strict`/`set-flow` → `invalid_input`;
  - `--max-cost` + stack → `cost_not_ready` (exit 1);
  - stack-результат `costKnown=false`; `appliedUsageKeys` отсутствует.
- Сверить §11.3 `(2b)`, §11.4 implement/merge, §11.6 cancel, §11.7; §11.5/2c
  явно не заявлять.
- Записать в отчёт команды, exit-коды, покрытые пункты, отклонения; не выводить
  секреты.

**Как?**

1. Запустить команды, сохранить хвост вывода.
2. Сверить с §11 построчно.
3. Записать отчёт; при красном тесте — вернуть карточку в работу, не расширяя
   scope.

**Зависимости:** C1–C12.

**Деградация/откат:** красный тест блокирует закрытие 2b; отчёт фиксирует
причину. Откат не требуется (только отчёт).

**Как проверить?**

```bash
npm run typecheck
npm test
git diff --check
test -f .context/code-verification-report-board-phase2b.md
git status --short
```

Ожидание: typecheck 0, `npm test` 0, diff-check 0, отчёт есть, в `git status`
нет неожиданных файлов вне SPEC/PLAN/кода 2b.

**Definition of Done:** все проверки зелёные; evidence записан; отчёт
перечисляет покрытые пункты §11 `(2b)`/§11.7 и явно оставляет 2c.

---

## 3. Как проверять план целиком

- `test -f PLAN.md`.
- `grep -n "^## C\|Type:\|Files:\|Status:" PLAN.md` — 13 карточек, у каждой
  Type/Files, шапка `Status: draft`.
- Каждая карточка имеет «Как проверить?» и `Definition of Done`; все проверки —
  команды/точечные тесты, не «посмотреть глазами».
- Зависимости C1→C13 не цикличны; первая карточка — lock.
- Покрытие §11 `(2b)`:
  - §11.3 resume — C8; cancel — C9;
  - §11.4 hash guard внутренних сессий — C6; hash guard перед
    commit/merge — C10; последовательные карточки/gate — C5; Q5 — C5;
    внешний merge/accept — C10; изоляция — C10/C13; session-регрессия — C13;
  - §11.6 cancel/help — C9/C12;
  - §11.7 — C1–C3.
- §3.5: п.1–3 → C5; п.4 → C6 (сессии) + C10 (commit/merge); п.5 → C8;
  п.6 → C9; п.7 → C10; п.8 → C10;
  п.9 → C7/C11; п.10 → C8/C10; п.11 → C1–C3; п.12 → C12.
- N1: C5 dynamic budget 72 для 8 карточек + absolute cap 128, тест
  8 карточек и тест аварийного цикла; C13 e2e повторяет.
- N2: C10 post-merge gate получает run-level baseline; тест pre-existing
  failure vs new failure.
- N3: C9 review-cancel сохраняет `close-report.md` байт-идентичным.
- N4: C5 knownModels = `options.agents[].model` + `options.model`; card.model
  только override; тест `provider/unknown-model`.
- Явно не входит и не проверяется как 2b: cost reconciliation,
  `appliedUsageKeys`, per-agent budget, live smoke, включение live flow
  (§11.5, §11.6 C16/live) — это 2c.

## 4. SPEC-DEFECT

Нет. SPEC §3.5/§3.6/§11.7/§15 не противоречат друг другу в рамках 2b.
Отдельно зафиксировано расхождение **кода** с SPEC §2.1: SPEC говорит
«`retry` сохраняет `stack_run`/`attempt`», а текущий `Board.retry`
инкрементирует attempt для всех flow. C8 приводит stack-ветку `retry` к §2.1
и §8.2 (attempt сохраняется), не меняя session-поведение; это восстановление
заявленного инварианта, а не новый scope и не переоткрытие Q1–Q5.

---

## Rework 1 (2026-12-08)

Источник: `.context/plan-review-report-phase2b.md` (0 Critical / 7 Major /
10 Minor, verdict fail). Scope 2b не менялся, SPEC не менялся. Карточек
по-прежнему 13; порядок и зависимости те же.

| Finding | Статус | Где именно изменено |
|---|---|---|
| **M1** `updateCard` без caller hash → probe не даёт `bothWin=0` | **fixed** | Design brief I1/I3, 1.5; C1 `withCardLock` принимает `expectedFileHash`, re-read под lock; C2 `updateCard` проверяет pre-lock hash, CAS по текущему snapshot, тест stale caller hash; C3 worker передаёт pre-lock hash, `oneWin=1` и ровно одна мутация |
| **M2** `impossible` трактовался как `spec` | **fixed** | C5 п.3: `spec` → blocked; `plan`/`needs-exploration`/`impossible` → один `cardPlanRework`, затем blocked; C5 тесты |
| **M3** Q5/availability preflight не в Files и не до claim | **fixed** | C5: добавлен `src/v2/team.ts`; `CardStackTask/Options.assignee/model`; preflight стека и effective implementer-модели в `runStackTask` до `board.claim`; тест «неизвестный агент/модель → board/worktree/card не изменены»; cost-preflight оставлен 2c |
| **M4** worktree удалялся `finally`, branch/base не durable | **fixed** | Design brief 1.6; C4 `worktreeBranch/BaseCommit/BaseBranch`; C8 убирает stack-`finally`-удаление, сохраняет branch/base, тесты blocked/resume/merge-fail/accept; C10 использует durable branch/base |
| **M5** удаление `plan_accepted` ломало auto-approval | **fixed** | C7 переводит `finalizeDiscover` auto-approval на `advance`/прямое продолжение; C11 таблица всех использований `plan_accepted`; тест «`questions=[]` → implementing в том же прогоне» |
| **M6** review-cancel оставлял `succeeded` | **fixed** | C9: `review → cancel` пишет `card.status=cancelled`, evidence — в событии/артефакте; тест review-cancel; Design brief I11/1.8 |
| **M7** `no-changes → submit(skipped)` мог дать `done` | **fixed** | C10: stack `no-changes` → board `blocked`, card `succeeded` evidence, `submit`/`accept` не вызываются, `done` нет; тест; Design brief I12/1.5/1.8 |
| **m1** `claimed` + `stack_run=NULL` не может писать tombstone | **fixed** | C9: `claimed` без `stack_run`/card — только board cancel; `claimed` с card — tombstone; тест оба случая |
| **m2** grace 60 c смешан с 5 c ожиданием | **fixed** | C1: 5 c только для живого/читаемого owner; нечитаемый моложе grace → busy, старше grace → takeover; тест через `utimes` |
| **m3** sync-модуль без механизма ожидания | **fixed** | C1: sync `Atomics.wait`, poll 25 ms, перечень call-site, тест ограниченного ожидания |
| **m4** forward-reference C5→C6 | **fixed** | C5 п.1 больше не вызывает C6; C6 добавляет guard внутренних сессий и входа в `succeeded`, C10 — перед commit/merge |
| **m5** hash guard не проверял `plan.json` | **fixed** | C6: пара `PLAN.md` + `plan.json` через `readPlanPair`, тест подмены `plan.json` |
| **m6** изменение `Board.retry` вне §3.5 | **fixed** | C8 D1 явно подтверждён: stack retry `+0`, session `+1`, reclaim/rework `+1`, тесты; Design brief 1.5/1.7 |
| **m7** nested lock `approveSpec` внутри `updateCard` | **fixed** | Design brief 1.5; C2: `approveSpec` — одна секция `withCardLock`, не вызывается внутри `updateCard`; тест double-lock |
| **m8** `appendUsage` мог вернуть `running` после cancel | **fixed** | C2/C5/C9: `appendSessionUsage` через `updateCard`, re-read, usage append, `status=cancelled` сохраняется; тест cancel-during-session |
| **m9** нет fake-hook для cancel во время сессии | **fixed** | C13: fake executor с `deferred`-hook, порядок session → cancel → release → assert no merge |
| **m10** `mechanical` у C2/C11 скрывает дизайн | **fixed** | C2 → `exploratory`; C11 остаётся `mechanical` с точной таблицей всех использований `plan_accepted` и тестом auto-approval |

**Отклонённых findings нет.** Все 7 Major и 10 Minor закрыты в рамках 2b; новых
карточек и нового scope не добавлено. Cost reconciliation/`appliedUsageKeys`/
per-agent budget/live smoke/live flow остаются 2c.

---

## Rework 2 (2026-12-08)

Источник: `.context/plan-review-report-phase2b.md`, раздел `## Re-review
(2026-12-08)` (VERDICT fail, 1 Major / 3 Minor). Scope 2b не менялся, SPEC не
менялся; карточек по-прежнему 13, порядок тот же.

| Finding | Статус | Где именно изменено |
|---|---|---|
| **N1** `MAX_PHASE_TRANSITIONS = 16` не покрывает 8 карточек | **fixed** | C5 «Transition budget»: `MAX_PHASE_TRANSITIONS` 16 → 128 (absolute emergency cap) в `src/v2/card-stack.ts`; `phaseTransitionBudget(cardCount) = min(128, max(16, 8*cardCount + 8))`, для 8 карточек = 72; бюджет вычисляется из `plan.json.cards.length` после `plan_review pass` и передаётся в `dispatch`; floor 16 до плана. C5 тесты: 8 карточек без `phase transition limit exceeded`, unit-тест искусственного always-advance цикла с инъектированным бюджетом 3; C11 не удаляет cap; C13 e2e 8 карточек |
| **N2** post-merge gate без run baseline | **fixed** | C10: `runTask(task, deps, baseline)` уже имеет `baselineBox`; `runStackTask` получает baseline третьим аргументом и передаёт в `completeExternalTask`; `gateAtHead(deps, baseline)` использует тот же run-level baseline, `Deps` не меняется; C10 тест pre-existing failing check vs новый failing check |
| **N3** review-cancel тест не проверял evidence | **fixed** | C9: тест review-cancel до cancel фиксирует `close-report.md`, после tombstone проверяет board/card `cancelled`, `stack_run`, `close-report.md` существует и байт-идентичен; C9 DoD обновлён |
| **N4** нет source of truth известных моделей | **fixed** | C5: knownModels = `options.agents[].model` (AgentRef из loadAgents/registry) + `options.model`; card.model — только override; effective implementer-модель резолвится как `resolveTaskModel` и проверяется `assertModelRef`; если `options.agents` задан, модель обязана быть в knownModels; тест `provider/unknown-model` при заданном agents детерминирован |

**N1 выбранный вариант:** (а) — динамический бюджет переходов от числа
карточек плюс абсолютный аварийный cap. `MAX_PHASE_TRANSITIONS` меняется
16 → 128; floor 16 сохраняет прежнее поведение малых планов; аварийный cap не
удаляется и проверяется отдельным тестом.

**Отклонённых findings нет.** 2c по-прежнему не входит: cost reconciliation,
`appliedUsageKeys`, per-agent budget, live smoke, включение live flow.
Gate/merge/accept не ослаблены; auto-accept/auto-merge/per-card merge/
параллельные внутренние карточки исключены.

---

## Rework 3 (2026-12-08, C6 plan-defect)

Источник: implementer `BLOCKED: plan-defect` по C6. Причина: stack-путь до C10
не вызывает `commitWorktree`/`mergeBranch`; это реальные точки только в session
`runTask`. Требование C6 «guard перед merge» и тест «SPEC перед merge» были
невыполнимы без мёртвого кода. SPEC/код/тесты не менялись; scope 2b не
расширялся; карточек по-прежнему 13.

| Finding | Статус | Где именно изменено |
|---|---|---|
| **C6 plan-defect:** guard перед `commitWorktree`/`mergeBranch` требовал вызовов, которых у stack ещё нет | **fixed** | C6 сужен до реально существующих точек: helper `assertCardDocumentsUnchanged` + `guardCardDocuments`, guard перед implementer/verifier/closing и на входе в `case "succeeded"` до внешнего финализатора; helper экспортируется для C10. Из C6 убраны требования/тесты «перед commitWorktree/mergeBranch» и «SPEC перед merge». DoD и «Как проверить» приведены к этим точкам. C6 Status остаётся без `[x]` — implementer отметит после приёмки. |
| **Merge guard перенесён в C10** | **fixed** | C10 «Что?»: непосредственно перед `commitWorktree` и `mergeBranch` вызывать `assertCardDocumentsUnchanged`/`guardCardDocuments`; mismatch → card/board `blocked`, commit/merge не запускаются. C10 зависит от C6 (уже было). C10 тест: подмена SPEC/PLAN.md/plan.json после `succeeded` → commit/merge не вызваны. C10 DoD обновлён. |
| **Порядок карточек/scope** | **unchanged** | C7–C9 не менялись; C10 acceptance расширен только явным переносом hash guard; 2c не входит. |

**Итог:** hash guard остаётся обязательным перед merge, но его место — C10,
где `commitWorktree`/`mergeBranch` реально появляются для stack-карточки.
C6 закрывает только существующие точки и остаётся выполнимым без мёртвого
кода.
