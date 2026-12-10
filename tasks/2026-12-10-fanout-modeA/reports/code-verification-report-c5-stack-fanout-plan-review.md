# Code verification — C5 stack-fanout-plan-review (independent, 2026-12-10)

VERDICT: fail
Defect class: code

> Отчёт implementer'а (отметка `Status: done` в `PLAN.md`) не считается
> evidence. Все четыре checks прогнаны лично в этом дереве; результаты ниже.
> Live/paid прогоны не запускались (ограничение SPEC §8/PLAN).

Карточка: `PLAN.md` C5 (строки 415–568), §1.1, §1.2 (инварианты 1–10), §1.3,
§1.4 (P1–P11), §1.6, §1.7, §4 (8.2–8.4). SPEC §2 S1/S2/S4/S6, §4.3, §4.8,
§4.9, §4.10, §4.11, §4.12, §8.2–8.4.

## 1. Checks (личный прогон)

| # | Команда | Exit | Ключевое число | Хвост |
|---|---|---|---|---|
| 1 | `npm run typecheck` | 0 | 0 ошибок | `> tsc --noEmit` (вывод пуст) |
| 2 | `node --import tsx --test --test-name-pattern "fanout" src/__tests__/v2/stack.test.ts` | 0 | tests 19 / pass 19 / fail 0 | `✔ runStack plan_review fanout` |
| 3 | `node --import tsx --test src/__tests__/v2/stack.test.ts` | 0 | tests 93 / suites 12 / pass 93 / fail 0 | `ℹ pass 93`, `ℹ fail 0` |
| 4 | `npm test` | 0 | tests 1234 / suites 167 / pass 1234 / fail 0 | `ℹ pass 1234`, `ℹ fail 0` |

Логи: `/tmp/c5v/{typecheck,fanout-pattern,stack,npmtest}.log`.
Заявленные числа implementer'а (19/93/1234/167) воспроизведены. Зелёные
checks **не отменяют** дефект из §2: он не покрыт тестами.

## 2. Дефект

**[Major] Не выполняется проверка `budget.maxCost` (и `usage.costKnown`) перед
волной fan-out.**

- Требование: SPEC §4.3 п.4 — «Проверяет `--max-cost`/per-agent budget до
  волны: … `budget.maxCost`: остаток > 0»; C5 «Что» п.4 — «`budget.maxCost`:
  остаток > 0. Одна функция на C5/C6/C7».
- Код: `src/v2/stack.ts:1594–1620`. `const budget = clampBudget(budgetFor(reviewer), options.maxCost)`
  вычисляется, но из него читается **только** `budget.maxSteps` (1597).
  Проверка `if (options.maxCost !== undefined)` (1603–1618) — это run-cap
  (`totalCost(state) >= options.maxCost`), а не per-agent cap.
  `agentBudgetError(...)` (единственная проверка `budget.maxCost`/`costKnown`)
  вызывается только из `executeStackStep` (`stack.ts:1233`), а волна обходит
  его: `options.executor.run(...)` вызывается напрямую (`stack.ts:1675`).
- Последствие: reviewer с `maxCost`-бюджетом, у которого остаток уже ≤ 0
  (например, после g1 → rework → вход g2) или стоимость unknown, всё равно
  открывает N новых сессий. `clampBudget` возвращает min(agent, run), но
  пониженный agent-cap нигде не читается. Run-cap (`--max-cost`) это не
  заменяет.
- Почему не поймано тестами: в C5 `budgetFor` используется только с
  `maxSteps` (`stack.test.ts:2963,2984`); reviewer-бюджета с `maxCost` в
  fanout-тестах нет. Для обычных шагов `maxCost`-бюджет есть и протестирован
  (`stack.test.ts:2333,2364,2443`), т.е. механизм реальный и достижимый из CLI
  (`cli.ts:2761 → policies.budgetFor`).
- Минимальный фикс: перед волной вызвать `agentBudgetError(budget, usageOf(...), reviewer, "fanout plan review")`
  (он уже покрывает `maxCost`, `costKnown` и maxSteps) либо добавить явные
  проверки `!usage.costKnown` и `usage.cost >= budget.maxCost`; тест:
  reviewer `{maxCost: X}` с `usage.cost >= X` (и с unknown cost) → 0 сессий.
  Та же функция понадобится C6.

## 3. Соответствие C5/SPEC (карта DoD ↔ evidence)

### 3.1. Исполнение и раскладка

| Пункт | Код | Тест/evidence |
|---|---|---|
| раскладка `planFanout` по пулу | `fanout.ts:319–352` | `fanout.test.ts` (C2) |
| пул `area` = id карточек принятого плана в порядке `PLAN.md` | `stack.ts:1402–1405` (`checkedPlan.plan.cards.map(id)`) | `stack.test.ts:2682–2703` (pool `["alpha","beta","gamma"]`, focus по одному) |
| ровно N сессий, 4-й нет | `stack.ts:1628–1725` | `stack.test.ts:2642–2680` (`calls` = 3 node-id; `plan-review` не исполнялся) |
| `stackPermissions("reviewer")`: edit/shell/subagent deny | `stack.ts:1427`, `roles.ts:40–42`, `pipelines.ts:3–7` | `stack.test.ts:2659–2666` |
| step id `plan-review-g<gen>-node-<i>`, не пересекается с legacy `plan-review` | `stack.ts:1484` | `stack.test.ts:2655–2657`, `2770–2774` |
| prompt `## Focus` + обязательный `outside focus` (M7) | `stack.ts:1321–1337` | `stack.test.ts:2664–2665` |
| preflight N моделей до первой сессии | `stack.ts:1494–1498`; run-level preflight `1992–1996` | код; C1/старый тест preflight, отдельного node-preflight теста нет (defense-in-depth, как и заявлено) |
| `budget.maxSteps`: `usage.sessions + N/remaining <= maxSteps`; отказ до волны; R13 remaining | `stack.ts:1595–1602` | `stack.test.ts:2955–2971`, `2973–3015` |
| `budget.maxCost`: остаток > 0 | **отсутствует** (`stack.ts:1594–1620`) | **нет теста → дефект §2** |
| `n > len(pool)` (area) — `invalid_input` до fan-out-сессии | `stack.ts:1460–1466` (`planFanout` бросает `FanoutInputError`) | `stack.test.ts:2938–2953` |
| non-git → `failed` до сессий | `stack.ts:1467–1473`, `1516–1522` | код; тест отнесён к C9 (§8.5) — см. §6 |

### 3.2. Checkpoint, стоимость, resume-контракт

| Пункт | Код | Тест/evidence |
|---|---|---|
| pending-слоты: `failed`, `fanout node pending`, `cost:0`, `costKnown:true`, `attempt:1` | `stack.ts:1339–1358`, `1503–1505` | код; `stack.test.ts:2705–2744` (в момент сессии N-1 pending; иначе in-flight) |
| `agentUsage ??= emptyAgentUsage()` до pending | `stack.ts:1501` | код; `stack.test.ts:2743` (sessions=3, не 4) |
| один persist манифеста+слотов | `stack.ts:1502–1506` | `persistRunState` атомарен (`pipeline.ts:107–122`) |
| in-flight: `costKnown:false`, `cost:undefined`, `error:"fanout node in-flight"`, persist до `run` | `stack.ts:1637–1659` | `stack.test.ts:2705–2744` (fake читает `run.json` в окне) |
| пересчёт `state.costKnown=undefined` только при `state.steps.every(isStepCostKnown)` | `stack.ts:1711` | `stack.test.ts:2741–2742` (`isRunCostKnown === true`) |
| настоящий unknown sticky | `pipeline.ts:195–204`; сброс только при `every` | C7 (R14); C5 не тестирует |
| attempt/prior-поля (R6): 1-й запуск `0/true`, retry — `priorCostKnown:false` для unknown-prior | `stack.ts:1631–1634`, `1687–1691` | `stack.test.ts:2737–2739`; retry — C7 |
| abort → слот `failed` + `run interrupted`, run interrupted | `stack.ts:1700–1703`, `1727–1729` | C7 |
| один writer `run.json`, валидный JSON после каждого коммита | `persistRunState` tmp+rename; вызовы только в адаптере | `stack.test.ts:2711` (чтение `run.json` из сессии) |
| hash guard SPEC/PLAN/plan.json до/после, сообщение с файлом | `stack.ts:1389–1397`, `1509–1515`, `1780–1793`; `readApprovedSpec`/`readCheckedPlan` | `stack.test.ts:2875–2914` (SPEC/PLAN/plan.json) |
| fingerprint до/после; запись → failed даже при `pass` | `stack.ts:1516–1525`, `1795–1804` | `stack.test.ts:2856–2873` |
| fingerprint `undefined` → failed до/после | `stack.ts:1467–1473`, `1795–1801` | код; тест C9 (non-git) |
| `aggregateFanout` вызывается | `stack.ts:1770–1778` | `stack.test.ts:2642+` |
| синтетический aggregate: legacy-id `plan-review`, `attempt=generation`, `cost:0`, `costKnown:true`, `priorCost:0`, `priorCostKnown:true`, полные поля, `sessionID:""` | `stack.ts:1834–1853` | `stack.test.ts:2668–2671`; artifact `2679` |
| `writeStepArtifact` aggregate + `writePlanReviewArtifact` | `stack.ts:1864–1865` | `stack.test.ts:2679` |
| артефакты `fanout-plan_review.json|.md` | `stack.ts:1907–1971` | `stack.test.ts:2677–2678` |
| `lastFanout` замена по `(phase,card)`, только не-blocked | `stack.ts:1544–1569` | `stack.test.ts:2775–2776` (g2, length 1); `2824` (blocked → нет) |
| `StackProgress` `fanout-node-start/end`, `fanout-aggregate` | `stack.ts:1662–1668`, `1715–1721`, `1866` | код; assert — C8 |

### 3.3. Инварианты state/переходы

| Пункт | Код | Тест/evidence |
|---|---|---|
| ранняя проверка активного манифеста до `n>1`/else (R2) | `stack.ts:2342–2361` → `1430–1446` (n/partition/seed/pool) | `stack.test.ts:3078–3100` (manifest n=3 + n=1 → `invalid_input`, 0 сессий) |
| `assertStackState` валидирует fan-out до ранних return (m10) | `stack.ts:391–403` (до `phase`-веток) | код; отдельного теста «битый манифест на discover» нет |
| `manifest.phase === state.phase` | `assertFanoutManifest(manifest, value.phase)` (400) | `stack.test.ts:3017+` косвенно |
| R4: точный набор node-слотов поколения | `assertFanoutNodeSlots` (465–479) | `stack.test.ts:3017–3054` (missing/extra) |
| R5: `fanoutGeneration` — целое ≥0 | `stack.ts:393–397` | `stack.test.ts:3056–3076` |
| P10 `n=1→n>1` legacy-слот без сводки → `invalid_input` | `stack.ts:1451–1458` | код; тест отнесён к C6/C7 (§4) — см. §6 |
| P11 `n>1→n=1` после завершённой фазы → `invalid_input` | `stack.ts:2346–2354` | `stack.test.ts:3102–3131` |
| `pass` → implementing | `stack.ts:1546–1557` | `stack.test.ts:2746–2781` (phase implementing, gen2) |
| `changes_requested` → один `planning`; повторный/`planRework=1` → `blocked` | `stack.ts:1531–1542`, `1560–1572` | `stack.test.ts:2746–2781`, `2783–2808` |
| `blocked` → `finish("blocked")`, манифест сохранён `aggregated`, `lastFanout` не пишется | `stack.ts:1534–1541`, `1575–1587` | `stack.test.ts:2810–2834`; `2783–2808` |
| `failed` узла → `finish("failed")`, успешные сохранены | `stack.ts:1770–1778`; `decideFanoutAggregate` проверяет failed первым | `stack.test.ts:2836–2854` |
| R9: resume blocked → hash/fingerprint, routing, 0 сессий | `stack.ts:1509–1525` → `1575–1587` | `stack.test.ts:2783–2808`, `2810–2834`, `2916–2936` (hash mismatch) |
| R1: сводка → очистка → routing одним persist; gen+1 на следующем входе; старые вердикты не переиспользуются | `stack.ts:1544–1557`, `1560–1569`; `1474` | `stack.test.ts:2746–2781` |
| `failed`/`interrupted` манифест сохраняют | возвраты без очистки (`1777`, `1727–1729`) | `stack.test.ts:2850–2853` |
| `deriveAgentUsage` пропускает pending и synthetic | `stack.ts:300–304` | `stack.test.ts:3153–3213` (sessions 0) |
| n=1 без манифеста/pending/aggregate | `stack.ts:2362–2444` (тело старой ветки байт-в-байт; diff без удалений) | `stack.test.ts:3133–3151`; 74 старых теста в 93 зелёные |

## 4. Отредактированный тест стабилизации

Прочитан `stack.test.ts:3078–3100`. Предикат:
`error instanceof FanoutInputError && error.code === "invalid_input" && /manifest n=3/.test(error.message)`.
Фактическое сообщение — `fanout config changed: manifest n=3, configured n=1`
(`stack.ts:1436–1439`). SPEC-уровневое требование (тип ошибки `invalid_input` +
сообщение о расхождении конфига) **не ослаблено**: проверяются и код, и текст;
дополнительно asserted `resumeExecutor.calls = []`. Замечание: regex привязан к
внутренней формулировке «manifest n=»; строже было бы `/n=3.*n=1/`, но это
усиление, а не потеря покрытия. **Подтверждено: ослабления нет.**

## 5. Регрессии и границы

- `git diff --name-only`: `src/v2/config.ts`, `src/v2/stack.ts`,
  `src/__tests__/v2/config.test.ts`, `src/__tests__/v2/stack.test.ts`;
  untracked: `SPEC.md`, `PLAN.md`, `src/v2/fanout.ts`,
  `src/__tests__/v2/fanout.test.ts`.
- `config.ts`/`config.test.ts` — C1 (структура `FanoutSettings`,
  `FanoutInputError`; проверено по diff), не C5. Всё дерево C1–C5
  незакоммичено, поэтому per-card атрибуция сделана по хункам, не по git.
- C5-хунки `stack.ts`: импорт, поля `StackCore`, `RunStackOptions.fanout`,
  `StackProgress`, 2 строки `deriveAgentUsage`, `assertStackState` (+18),
  `runFanoutPhase` (+652), 18 строк в ветке `plan_review`, +1 закрывающая
  скобка. Удалений в `stack.ts` всего 4: сигнатура `assertStackState` и её
  вызов. Старая n=1-ветка не переписана.
- `stack.test.ts`: 0 удалённых строк тестов (только изменённая строка импорта)
  → существующие ожидания не правились; +19 новых тестов.
- `package.json`/`package-lock.json` — diff пуст; новых зависимостей нет.
- `pipeline.ts`, `cli.ts`, `card-stack.ts`, `team.ts`, `swarm.ts`,
  `verdict.ts`, `roles.ts`, `pipelines.ts`, V1 — не изменены
  (`git status` пуст по этим путям).
- Скрытое состояние: единственный writer `run.json` — `persistRunState`;
  `state.stack.agentUsage`/`costKnown` меняются только в `runStack`-адаптере.
- Контракты: `RunStackOptions` расширен опциональным полем; `assertStackState`
  получил второй аргумент с дефолтом — старый вызов не ломается (вызов один,
  обновлён).
- n=1: старые step id/артефакты/resume; `config`/`card-stack`/`cli-stack`
  покрыты общим `npm test` 1234/1234.
- Debug-мусор/пустые catch: в `fanout.ts`/`stack.ts`/`stack.test.ts` нет
  `console.log`/`TODO`/`@ts-ignore`/`catch {}`.

## 6. Что не удалось проверить и почему

- Live/paid прогоны — запрещены ограничением SPEC §8/PLAN; acceptance только
  fake executor.
- `run.md`-таблица fan-out и прогресс в CLI — C8 (рендер `pipeline.ts`,
  `printStackProgress`); в C5 есть только типы/события и `lastFanout`.
  Отнесение корректно: §1.3/P7 отдают `pipeline.ts` C8, C8 «Как» содержит
  тесты `run.md`, а C5-тест «run.md таблица g2» из «Как» п.5 — дубль,
  который до C8 невыполним (см. §7).
- Crash/in-flight resume под cap, retry `priorCostKnown=false`, sticky unknown,
  aggregate `parseVerdict(text)` на resume — C7 (§8.3, R14, §4.10).
- non-git → failed до сессий — C9 (§8.5); код-путь есть.
- P10 (mixed `n=1→n>1`) — guard есть (`stack.ts:1451–1458`), но тест в C5 не
  написан; отнесён к C6/C7 таблицей §4 — проверять там.
- Per-node `model`/`sessionID`/`totalCost` в C5-тестах не ассертятся
  (код сохраняет поля executor'а; `agentUsage`/aggregate cost проверены);
  полный assert — C9-фикстура (§8.5).
- Environment-блокеров нет: все 4 команды запускались локально.

## 7. Наблюдения (не блокеры; рекомендации)

1. **Бюджет `fanout.ts`: 647 строк против «≤ ~350» (§1.6).** Внутреннее
   напряжение плана: C5 «Как» п.1 сам требует манифест-типы и
   `assertFanoutManifest` в `fanout.ts`, а строгая валидация манифеста и
   сводок (fail-closed, SPEC §4.10) — это ~230 строк. Формально это
   **наблюдение (pass-уровень)**, не `Defect class: plan`: §1.6 — бюджетная
   оценка, а не acceptance/SPEC-критерий, и ни один чек не меряет строки.
   Рекомендация для C10/follow-up: обновить §1.6 фактической оценкой либо
   вынести валидацию чекпоинта в `fanout-checkpoint.ts`, если C10 будет
   трогать модуль. Не раздувать дальше в C6.
2. **`run.md`-таблица g2 в C5 «Как» п.5** — выполнима только после C8 (рендер
   `pipeline.ts`). Отнесение к C8 корректно по §1.3/P7; в PLAN стоит убрать
   дубль из C5-тестов, чтобы карточка не выглядела недоделанной.
3. **Порядок guard vs aggregate:** в коде `aggregateFanout` считается
   (в памяти) до hash/fingerprint-guard (`stack.ts:1770` → `1780–1804`),
   хотя C5 п.8/§4.3 перечисляют guard первым. Persist/артефакт при
   расхождении не пишутся, resume перепроверяет guard до сессий, поэтому
   небезопасного выхода нет; при желании — переставить в C7/C10.
4. **`assertFanoutNodeSlots` при `steps.length === 0`** возвращается без
   проверки (`stack.ts:466`). Оплаченных результатов в таком чекпоинте нет,
   поэтому деньги не теряются, но fail-closed формально слабее; ужесточить в C7.
5. **Prompt узла всегда говорит «диапазон карточек плана»** (`stack.ts:1330`),
   хотя `review.partition:"angle"` допустим C1. Для angle-режима формулировка
   вводит в заблуждение; поправить при первом использовании (C9/C10).
6. **Progress-события не ассертятся в C5** — C8; `formatFanoutProgress` ещё
   не существует (C8). Соответствует границам.
7. **Нет теста reviewer `maxCost`-бюджета** — прямое следствие дефекта §2;
   добавить вместе с фиксом.

## 8. Итог

- Функционально C5 в основном соответствует карточке и SPEC: раскладка,
  read-only N сессий, generation-id, pending/in-flight, aggregate, hash/
  fingerprint guard, routing/R9, R2–R5, P10/P11-гарды, M7 и строгий n=1 —
  подтверждены кодом и тестами; все 4 checks exit 0.
- **Один реальный SPEC-дефект:** отсутствует pre-wave проверка
  `budget.maxCost`/`usage.costKnown` для reviewer (`stack.ts:1594–1620`),
  хотя SPEC §4.3 п.4 и C5 п.4 её требуют; тестом не покрыта.
- `fanout.ts` — 647 строк (заявлено 647; бюджет §1.6 — наблюдение).
- Стабилизированный тест (`manifest n=3 → n=1`) не ослаблен.
- Переходить к C6 **нельзя** до фикса: добавить `budget.maxCost`-проверку
  (+тест) — 5–10 строк; после этого C6 можно начинать (C6 зависит от C5).

---

## Повторная верификация C5 (rework=1, 2026-12-10)

VERDICT: pass
Defect class: none

> Раздел §1–§8 выше сохранён как история (fail по `budget.maxCost`). Ниже —
> независимая перепроверка после rework. Отметка implementer'а не считается
> evidence: все 4 checks прогнаны лично, код и оба новых теста прочитаны.

### R1. Checks (личный прогон)

| # | Команда | Exit | Ключевое число | Хвост |
|---|---|---|---|---|
| 1 | `npm run typecheck` | 0 | 0 ошибок | `> tsc --noEmit` (вывод пуст) |
| 2 | `node --import tsx --test --test-name-pattern "fanout" src/__tests__/v2/stack.test.ts` | 0 | tests 21 / pass 21 / fail 0 | `ℹ pass 21`, `ℹ fail 0` |
| 3 | `node --import tsx --test src/__tests__/v2/stack.test.ts` | 0 | tests 95 / suites 12 / pass 95 / fail 0 | `ℹ pass 95`, `ℹ fail 0` |
| 4 | `npm test` | 0 | tests 1236 / suites 167 / pass 1236 / fail 0 | `ℹ pass 1236`, `ℹ fail 0` |

Логи: `/tmp/c5v2/{typecheck,fanout-pattern,stack,npmtest}.log`. Заявленные
implementer'ом 0 / 21 / 95 / 1236 воспроизведены полностью. Оба новых теста
видны в прогоне №2 (строки 14–15 лога).

### R2. Снятие Major-дефекта §2

**Код (актуальные строки `src/v2/stack.ts`).** В `runFanoutPhase` после
`maxSteps`-проверки, до перехода `planned → running` и до `executor.run`:

```ts
1594:  if (runnable.length > 0) {
1595:    const budget = clampBudget(options.budgetFor?.(options.agents.reviewer), options.maxCost);
1596:    const usage = usageOf(live().agentUsage, options.agents.reviewer);
1597:    if (budget?.maxSteps !== undefined && usage.sessions + runnable.length > budget.maxSteps) { ... }
1603:    // Per-agent maxCost/unknown-cost check; the wave calls executor.run directly
1604:    // and would otherwise bypass executeStackStep's agentBudgetError.
1605:    const budgetError = agentBudgetError(
1606:      budget, usage, options.agents.reviewer, "fanout plan review");
1611:    if (budgetError !== undefined) {
1612:      return { kind: "return", result: finish("failed", budgetError) };
1613:    }
```

- `agentBudgetError` (`src/v2/registry.ts:356–375`) — та же функция, что у
  `executeStackStep` (`stack.ts:1233`); при `budget.maxCost !== undefined`:
  `!usage.costKnown` → ошибка (fail-closed), `usage.cost >= budget.maxCost` →
  ошибка. То есть «остаток > 0» и «unknown → fail-closed» покрыты.
- Порядок доказан: `finish("failed")` на 1612 выполняется до
  `options.executor.run(...)` на 1686 и до старта любой волны; при ошибке
  сессии не открываются, `manifest` остаётся в checkpoint (finish только
  пишет `state.status/error`).
- `budget` — это `clampBudget(budgetFor(reviewer), maxCost)`, т.е. учитывает
  и per-agent cap, и run-cap. Run-cap-проверки (1614–1630) сохранены.

**Тесты.** Оба новых теста в `stack.test.ts`:

- `2973–3006` «stops before the wave when the reviewer maxCost budget is
  exhausted»: после волны usage reviewer перезаписывается на
  `{ cost: 5, costKnown: true, sessions: 3 }` (2988), resume с
  `budgetFor: reviewer → {maxCost: 1}` (2999); assert
  `resumeExecutor.calls = []` (3003), `status === "failed"` (3004),
  сообщение `/budget reached before fanout plan review/` (3005).
- `3008–3041` «stops before the wave when reviewer cost is unknown under an
  agent cap»: usage `{ cost: 1, costKnown: false, sessions: 3 }` (3023),
  тот же cap; assert `calls = []` (3038), `failed` (3039),
  `/cost is unknown for reviewer before fanout plan review/` (3040).

Оба теста падают на старом коде (волна стартовала бы) и проходят на новом;
личный прогон — 21/21, они в списке pass. Сообщения в assert'ах приходят
именно из `agentBudgetError`, т.е. проверяется нужная ветка, а не соседний
guard.

### R3. Регрессии (точечная сверка с картой §3)

- `stack.test.ts`: удалена ровно 1 строка (импорт `loadRunState, runDirFor`);
  остальные 694 добавленных строки — новый fanout-describe. 74 исходных
  теста не менялись и зелёные (95 = 74 + 21 fanout).
- Якоря после вставки +11 строк (вставка 1603–1613): step id
  `plan-review-g${generation}-node-${index}` — 1484 (без сдвига, до вставки),
  `agentUsage ??=` — 1501, pending-слот (`cost:0`, `costKnown:true`,
  `error:"fanout node pending"`, `attempt:1`) — `fanoutPendingSlot`
  1341–1360, `deriveAgentUsage` skip pending/synthetic — 304,
  `every(isStepCostKnown)` → `state.costKnown=undefined` — 1722,
  `executor.run` — 1686 (+11), aggregate legacy-id `plan-review`,
  `attempt=generation`, `cost:0`, `priorCost:0`, полные поля — 1844–1866,
  `writePlanReviewArtifact` — 1876, hash/fingerprint guard — 1796–1814,
  routing/R9 (`aggregated` без сессий) — 1526–1587, R2 (ранний
  манифест-чек) — `stack.ts:2356–2364`, R4/R5/m10 — `assertStackState`
  371–403 + `assertFanoutNodeSlots` 461–481, n=1-ветка — 2364+.
- Единственные удаления в `stack.ts` — сигнатура `assertStackState` и её
  вызов (2 строки), т.е. правка C5, не rework. `diff numstat`: stack.ts
  +748/−2, test +694/−1.
- P8/commit-queue/pre-post guard, aggregate, R4/R5/P10/P11/M7 — тесты из
  §3 присутствуют и зелёные: «persists pending slots…», «runs exactly n…»,
  «routes… generation-2», «blocks… keeps the manifest…», «stops immediately
  on a blocked aggregate…», «fails the phase when… fingerprint…», «fails
  closed when SPEC.md…», «rejects a missing or extra node slot…», «rejects a
  negative fanoutGeneration…», «rejects an active manifest when review.n
  drops to 1…», «rejects n=1 after a completed fan-out phase…», «does not
  derive phantom reviewer sessions…».
- `stackPermissions("reviewer")` deny edit/shell/subagent и отсутствие
  4-й сессии — `stack.test.ts:2642–2680` (pass).
- Debug-мусор (`console.*`, `TODO`, `@ts-ignore`, `catch {}`) в изменённых
  файлах — не найден.

### R4. Границы rework'а и файлы

- По mtime: `stack.ts` 18:01, `stack.test.ts` 18:01, `PLAN.md` 18:02 —
  после прошлого отчёта (17:59:56). `fanout.ts` — 17:40 (647 строк,
  `wc -l`), `config.ts` — 16:58, `pipeline.ts` — 2026-12-02, `cli.ts` —
  2026-12-09, `package.json` — 2026-11-22. То есть после rework изменены
  ровно 3 файла: `src/v2/stack.ts`, `src/__tests__/v2/stack.test.ts`,
  `PLAN.md`; `fanout.ts`/`pipeline.ts`/`cli.ts`/`package.json` не тронуты.
- C6 втихую не реализован: добавлена только pre-wave проверка в
  `runFanoutPhase` через существующий `agentBudgetError`; новых функций
  верификации/C6-веток нет.
- `PLAN.md:417` — `fanout tests 21/21, stack tests 95/95, typecheck 0,
  npm test 1236/1236`; совпадает с личным прогоном.

### R5. Что не удалось проверить

- Live/paid прогоны — запрещены SPEC §8/PLAN; acceptance на fake executor.
- `fanout.ts` 647 строк > оценки §1.6 — остаётся наблюдением §7.1 (не
  acceptance-критерий), rework его не касался.
- Прочие отложенные пункты §6 (C7/C8/C9) — вне C5, не изменились.

### R6. Итог rework

- Major-дефект §2 снят: pre-wave `agentBudgetError` вызывается до волны,
  покрывает `budget.maxCost` и `usage.costKnown`, отказ `failed` до сессий;
  два теста это фиксируют (`executor.calls` пуст).
- Новых дефектов и регрессий не найдено; все 4 checks exit 0.
- **C6 можно начинать** (это не второй fail — S9 stop не применяется).
