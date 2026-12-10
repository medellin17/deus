VERDICT: pass

## Четвёртый прогон (2026-12-10, plan_rework=3)

> Прочитано с диска: `PLAN.md` (1111 строк), `SPEC.md` (806 строк, `Status: active — confirmed`, не менялся), `.context/plan-review-report.md` (412 строк, проходы 1–3). Код сверен: `stack.ts:1298-1305`, `:2091-2107`, `:2236`, `:2255`, `:277-291`, `:340-417`, `:1143-1257`, `:1628-1710`, `:2052-2213`; `cli.ts:1053-1058`; `pipeline.ts:107-122`, `:195-204`, `:340-463`; `pricing.ts:157-170`; `verdict.ts:83-138`; `types.ts:91`; `config.ts:196-233`; `registry.ts:356-375`. `git status --short`: untracked `PLAN.md`/`SPEC.md`, код чист; `git diff --stat` пуст. Live/paid не запускались; `npm test`/`npm run typecheck` не запускались (ГИПОТЕЗА: baseline зелёный). `PLAN.md`, `SPEC.md`, код и конфиги не менялись. Это четвёртый проход, `plan_rework=3`.
>
> История: проход 1 — fail 1C/8M/10m; проход 2 — fail 0C/1M/7m (R1–R8); проход 3 — fail 0C/2M/5m (R9–R15). Полные детали — в ответах предыдущих сессий.

### Итог

- **[Critical]: 0**
- **[Major]: 0**
- **[Minor]: 3**
- **Вердикт: pass** — блокирующих C/M нет; Minor 1–3 не блокируют реализацию.
- **P11: принимаю**; **R9(b): принимаю** (с оговоркой Minor 1).

### Матрица закрытия R9–R15

| # | Находка третьего прохода | Статус | Доказательство в PLAN (строки) |
|---|---|---|---|
| R9 | blocked-by-routing очищал манифест → resume платил N сессий | **закрыта** (остаточная Minor 1) | §1.1 44–58; C5 485–499; C6 597–627; C7 721–726, 741–742; тесты C5 539–542, C6 645–648, C7 750–751; §4 8.3 990, 8.4 1005; §5.5 1089. Routing вычисляется до очистки; outcome `blocked` сохраняет манифест в `aggregated`, `lastFanout` не пишет; resume `aggregated` не запускает узлы, сверяет hash/fingerprint с `hashBefore` и возвращает blocked. |
| R10 | `n>1 → n=1` переиспользовал aggregate (`attempt=generation`) | **закрыта** | P11 123; C6 617–622, 646–649; C7 687–689, 752; C5 511–514; C10 908–909; §4 8.3 992; §5.5 1090. При эффективном n=1 и сводке для `(phase, card)` повторный вход — `invalid_input` до сессий; clean n=1 и другая фаза не затронуты. |
| R11 | C5-тест «обе сводки» после plan_review rework невыполним | **закрыта** | C5 535–538 — одна сводка plan_review поколения g2 + таблица `run.md`; C6 642–645 — «обе» только для verify-rework (разные фазы); C8 816–817; §4 8.5 1014; §5.5 1091. Ключ `(phase, card)` сохранён. |
| R12 | Сводка на blocked + рендер без dedupe → две таблицы | **закрыта** | §1.1 52–57; C5 483–484; C6 604–611, 625–627; C8 795–801, 817–818; §4 8.5 1014; §5.5 1092. Сводка только на `pass` и `changes_requested`→rework, не на blocked; blocked сохраняет active manifest; `writeRunSummary` дедуплицирует `(phase, card)` с приоритетом active; тест «ровно одна таблица». |
| R13 | resume использовал полное N вместо remaining | **закрыта** | C5 442–446; C7 750–751; §4 8.3 975; §5.5 1093. `usage.sessions + remaining <= maxSteps`; первый вход — N, resume — pending/inflight; тест 2 succeeded + 1 pending при `maxSteps = N`. |
| R14 | Не было явного assert unknown-prior | **закрыта** | C7 710–713, 746–750; §4 8.3 991; §5.5 1094. Known-волна → `isRunCostKnown === true`; unknown-prior retry → `false` и `state.costKnown === false`; контроль known-prior → `true`. |
| R15 | §1.3/§1.2 не обновлены после R7/R1 | **закрыта** | §1.3 89 — `formatFanoutProgress`/`renderFanoutRunSummary`; §1.2 80 — хеши SPEC/PLAN/`plan.json`; §5.5 1095. |

### Новые находки четвёртого прохода

**[Minor] 1 | PLAN C7 727–730; R9(b), C5 491–495, C7 721–726 | Проверка aggregate-слота на resume требует совпадения со сводкой `lastFanout`, но blocked-by-routing сводку не пишет (R9/R12) — при буквальной реализации blocked-resume вернёт `invalid_checkpoint` вместо `blocked`.**
Альтернатива: проверять сводку только при её наличии; для blocked сверять `parseVerdict(text)` с `manifest.aggregate`/`verdict`; существующий тест blocked-resume (C5 539–542, C6 645–648, C7 750–751) должен остаться зелёным. Это локальная неоднозначность проверки, а не отмена решения R9(b).

**[Minor] 2 | PLAN C5 500–501, 507–509; `stack.ts:277-291` | `deriveAgentUsage` пропускает только pending-слоты; синтетический aggregate-слот (`sessionID:""`, `attempt=generation`) при отсутствии `agentUsage` будет посчитан как сессии reviewer/verifier.**
Альтернатива: в `deriveAgentUsage` пропускать `sessionID === ""` (или явный aggregate-маркер); тест «legacy checkpoint без `agentUsage`, но с aggregate-слотом, `maxSteps` не отказывает». Нормальный fanout создаёт `agentUsage` до pending, поэтому это edge/crafted-случай, не блокер.

**[Minor] 3 | PLAN C6 645–648, C7 746–756, C5 511–514 | Тестовая матрица R9/P11 неполна: нет отдельного кейса `cardPlanRework` исчерпан (C6 проверяет только `cardRework`), нет plan_review-кейса P11 (проверен только verify), нет кейса hash/fingerprint mismatch на blocked-resume.**
Альтернатива: добавить три кейса в C6/C7; поведение в PLAN уже описано, это test coverage, а не дыра решения.

### Вердикт по P11

**P11 принимаю.** (a) clean n=1 без сводки не затронут; (b) P10 и P11 взаимоисключающи по эффективному n (P10 — только n>1, P11 — только n=1), ошибки различимы, запрещённых состояний нет; (c) после fanout-pass повторный вход в ту же фазу (например, plan_review после plan rework) при n=1 отклоняется — это осознанное fail-closed ограничение mixed-mode, зафиксировано в C10 908–909; для verify-кейса R10 тест C6 648 есть; (d) ключ `(phase, card)` не нарушает независимость review/verify; (e) P11 проверяется только при наличии сводки, n=1-ветка без сводки не меняется. Оговорка — Minor 3 (plan_review-тест).

### Вердикт по R9(b)

**R9(b) принимаю.** (a) routing вычисляется до очистки; `pass`/`changes_requested`→rework пишут сводку, очищают манифест, затем routing; blocked сохраняет манифест `aggregated`, сводку не пишет; (b) уточнение к SPEC §4.10 — легитимная дизамбигуация: строка «aggregated + blocked» применяется по routing outcome, потому что `changes_requested + spec|environment` по SPEC §4.8 маршрутизируется в `blocked`, а OQ3 требует терминальности; иначе строка «aggregated + changes» противоречила бы OQ3; (c) при изменении дерева после blocked resume даёт `failed` по общему hash/fingerprint guard (C7 676–677, 721–726), не blocked — это соответствует SPEC §4.10 и не тратит сессии; отдельного теста нет (Minor 3); (d) orphan-правило C7 690–698 для сохранённого манифеста проходит: набор node-слотов точно сверяется с `manifest.nodes[].stepId`, aggregate имеет legacy-id и в набор не входит; (e) три blocked-кейса в тестах есть: plan_review второй changes (C5 539–542), verify spec/environment (C6 645–648), card rework limit (C6 647–648); `cardPlanRework` — Minor 3.

### Регрессии от правок R9–R15/P11

- **R9(b)** не ослабляет OQ3: blocked-by-routing resume не открывает сессий; C12/exit 2/apply-merge не меняются; `run.md` на blocked — active manifest с dedupe; clean n=1 не затронут.
- **P11** не ломает clean n=1 и разные фазы; mixed same-phase `n>1→1` отклоняется fail-closed (в т.ч. plan_review после pass + plan rework) — это ограничение, а не регрессия чистого n=1; C10 фиксирует.
- **R11/R12** механически выполнимы: замена по `(phase, card)` даёт одну plan_review-сводку g2; blocked не пишет сводку; `writeRunSummary` dedupe active priority; тест C8 817–818.
- **R13** remaining не ломает мягкий cap SPEC §4.3 п.4: phase-level проверка авторитетна, overshoot ≤ N; тест C7 750–751.
- **R14** ассерты ловят R3a; **R15** §1.3/§1.2 согласованы; C9 (gitRepo/crafted non-git), C10 (P10/P11, cost, close-evidence), §6 non-goals — противоречий не найдено.
- **Не ослаблено:** strict verdict (`verdict.ts:83-138`), aggregate cost 0/не в `agentUsage`, hash guard fail-closed, `n=1`-совместимость (новые поля опциональны; P10/P11 не срабатывают без манифеста/сводки), non-goals SPEC §5, OQ1/OQ2/OQ3/OQ4, P10-условие «только при n>1».

### Допущения и условия

- `npm test`/`npm run typecheck` не запускались; baseline зелёный — ГИПОТЕЗА.
- P7 (минимальная правка `pipeline.ts:writeRunSummary`) остаётся принятым исключением; SPEC §7.1 буквально не обновлён — архитектурная пометка, не блокер (позиция предыдущих проходов).
- P11 намеренно отклоняет same-phase `n>1→1` после завершённой fanout-фазы; если пользователь ожидает этот workflow с n=1, это ограничение, а не баг. C10 документирует.
- R9(b) трактует routing outcome blocked как SPEC §4.10 «aggregated + blocked»; это осознанная дизамбигуация, C10/§5.5 фиксируют.
- `loadConfig` добавляет `fanout: undefined`; существующий `config.test.ts:23` (`deepEqual(..., {})`) проверяет отсутствие конфига — по текущему коду `loadConfig` уже возвращает undefined-поля, поэтому семантика не меняется (ГИПОТЕЗА: baseline зелёный).

### Что исправить до кода (не блокирует)

1. C7 727–730: сделать проверку aggregate-слота условной (сводка есть) или сверять с `manifest.aggregate` для blocked.
2. C5/`deriveAgentUsage`: пропускать `sessionID === ""`/aggregate, чтобы legacy-resume без `agentUsage` не считал фантомные сессии.
3. Добавить тесты: `cardPlanRework` exhausted, P11 plan_review, blocked-resume hash mismatch.

### Короткий итог

**VERDICT: pass**
**Critical/Major/Minor: 0 / 0 / 3**
**P11: принимаю** (mixed `n>1→n=1` fail-closed; clean n=1 не затронут).
**R9(b): принимаю** (blocked сохраняет манифест; SPEC §4.10 — легитимная дизамбигуация).
**Top-3:** (1) C7 aggregate-сводка на blocked — Minor; (2) `deriveAgentUsage` aggregate — Minor; (3) тест-матрица R9/P11 — Minor. Блокирующих C/M нет.
