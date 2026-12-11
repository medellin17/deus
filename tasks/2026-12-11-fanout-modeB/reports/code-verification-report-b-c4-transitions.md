# Code verification — C4 fan-out B, угол «resume-переходы и mixed-mode»

VERDICT: fail
Defect class: code

Scope: только переходы resume/mixed-mode (SPEC §4.5–4.6, Q5/Q7; PLAN §1.1 + карточка C4).
Детали asserts/scoping (угол 2) не вердиктятся — кроме влияния на переходы (находка F1 ниже).

## Проверки (команда → exit → число)

| Команда | Exit | Результат |
|---|---|---|
| `node --import tsx --test --test-name-pattern="<16 имён C4>" src/__tests__/v2/stack.test.ts` | 0 | tests 16, pass 16, fail 0 |
| `node --import tsx --test src/__tests__/v2/stack.test.ts` | 0 | tests 157, pass 157, fail 0 (suites 15) |
| `npm run typecheck` | 0 | 0 ошибок |
| `node --import tsx /tmp/opencode/c4-transition-probe.mts` (верификаторский стенд вне репозитория: A judging+pending, B planned, C inflight) | 0 | A: вызовы `[plan-g1-node-1, plan-g1-judge, plan-review, implement-alpha]`, winner 0, judge attempt 2. B: `[plan-g1-node-0, plan-g1-node-1, plan-g1-judge, …]`, winner 0. C: `[plan-g1-node-1, plan-g1-judge, …]`, node-1 attempt 2, winner 0. (`status:"failed"` в probe — остановленный implementer стенда после принятого плана; winner выставлен = фаза planning завершена.) |

## Карта DoD/acceptance ↔ evidence

| Пункт (фокус угла) | Evidence | Итог |
|---|---|---|
| `planned`: только pending | Probe B: resume из `planned` (все слоты pending) → ровно 2 планера + судья, winner 0. Код: создание манифеста — pending-слоты (`stack.ts:2347-2351`), `planned→running` persist до волны (`2559-2563`). Прямого теста в 16 нет — закрыто probe+чтением. | OK |
| `running`: succeeded не повторяются; failed — только при 0 валидных (снимок на входе) | Тесты «resumes a wave without repeating succeeded candidates» (0 планеров, failed-слот не тронут, стоимость сохранена), «retries only pending and in-flight candidates when a valid candidate exists» (только pending node-1 attempt=1), «retries only failed candidates after an all-invalid failure» (succeeded-невалидный prose не тронут, failed → attempt=2). Код: `validBeforeWave` снимком до волны (`2516-2525`). | OK |
| `running`: истинный in-flight кандидат добирается, attempt+1 | Тест с именем «in-flight» фактически ставит pending; probe C (node `inflight` + in-flight слот): ровно 1 вызов `plan-g1-node-1`, attempt=2. | OK (probe) |
| `judging`: только судья (failed-слот) | Тест «retries a failed judge session and only the judge»: 0 планеров, 1 судья attempt=2, один слот, `-attempt-2`, `priorCost` сохранён. | OK |
| `judging`: reparse `slot.text` до бюджетных гейтов, 0 сессий | Тест «reparses stored judge text…»: валидный stored text → 0 вызовов, тот же winner; при исчерпанных `maxSteps`/`maxCost` (ровно ==) — так же 0 сессий. Код: reparse-ветка `2763` строго до судейских гейтов `2811+`; волновой гейт при пустом runnable пропускается. | OK |
| `judging`: invalid text → `failed` без сессии; следующий resume — судья attempt=2 | Тест «fails closed on invalid stored judge text»: 0 сессий, слот failed, статус манифеста остаётся `judging`, повторный resume — 1 судья attempt=2, 0 планеров; под исчерпанным бюджетом конверсия в failed не маскируется (`==` cap). Код: `2788-2802`, attempt из `manifest.judge` (`2844-2845`). | OK |
| `selected`: scores/winner без новых сессий | Тест «resumes selected scores without a new judge session»: 0/0, тот же winner, план записан. Код: `selected` пропускает волну (`2515`), `writeWinnerPlan` пересчитывает и сверяет winner (`2705-2707`, `2419-2424`). | OK |
| `failed` только при 0 валидных / mid-wave снимок | Тесты выше + «retries only failed… after an all-invalid failure». Код: `validBeforeWave` фиксируется до запуска волны, runnable-массив не пересчитывается по ходу. | OK |
| Mixed-mode: legacy `plan`-слот + `n>1` → `invalid_input`, 0 сессий | Тест «rejects enabling plan fan-out over a legacy planning slot». Код: dispatch `3484` → `runPlanFanout:2317-2322`. | OK |
| Mixed-mode: смена `n`/`select` при активном манифесте → `invalid_input` до сессии | Тест «rejects a changed plan fan-out config on resume» (варианты n=3, select=off, n=1 — все `invalid_input`, 0 вызовов). Код: `2301-2307` до любой сессии. | OK |
| Mixed-mode: `n=1` при манифесте диспатчится в `runPlanFanout` | Третий вариант того же теста; dispatch `3484`: манифест есть ⇒ `runPlanFanout`, mismatch n=1≠2 → `invalid_input`. | OK |
| Q7: один планер на переделку при включённом fanout | Тест «runs one planner rework even when fan-out is configured»: ровно один `plan`, 0 `plan-g*`/судьи, `planRework` остался 1. Код: `singlePath` (`3479-3483`) при отсутствии манифеста. | OK |
| Совместный B+A прогон, resume посреди A-волны | Тест «keeps mode A fan-out working after a mode B wave»: B-волна (n=3) → A `plan_review` (n=2), node-1 невалиден → resume вызывает только `plan-review-g1-node-1`, A-манифест закрыт, `lastPlanFanout.winner` сохранён, 3 `plan-g*` слота на месте. | OK |
| `judging`: кандидаты не запускаются вообще (§1.1(г)) — **безусловно** | **Probe A — НАРУШЕНИЕ.** Чекпоинт `judging` + pending-кандидат (node-1 → pending/pending-слот, валидный node-0, failed судья): assert'ы пропускают, resume запустил платного планера `plan-g1-node-1`, затем судью attempt=2. Легитимные crash-окна такого состояния не производят (судья персистится после `Promise.all` волны, `stack.ts:2680→2881`), но карточка C4 требует: неоднозначный checkpoint — `invalid_checkpoint` до сессии, «деньги не тратятся». Код: волновой блок выполняется при любом `status != selected` (`2515`), runnable включает pending/inflight всегда (`2522`), а вариант «judging + 0 валидных + failed-done» по тому же пути перезапустит failed-кандидатов (чтение кода, probe не гонялся). | **FAIL (F1)** |

## Находки

### F1 [Major, переход] Из `judging` может запуститься волна кандидатов — противоречит PLAN §1.1(г) и карточке C4 («только судья»)
- Доказано probe A выше (exit 0 стенда, вызовы зафиксированы). Корень: `runPlanFanout` входит в волновой блок при `status="judging"`; «только судья» держится лишь на инварианте легитимного чекпоинта (≥1 валидный, все узлы done), который assert'ы не проверяют (нет требования `judging ⇒ все nodes done ∧ ≥1 valid` — `assertPlanFanoutManifest`, `plan-fanout.ts:404+`).
- Влияние: подделанный/повреждённый `run.json` в состоянии `judging` тратит платные сессии планеров вопреки «ошибки до сессии; деньги не тратятся» (PLAN C4, зависимости/деградация) и может поменять состав валидных до reparse сохранённого текста судьи.
- Направление фикса (не реализовано верификатором): либо волновой блок пропускается при `judging` (runnable = ∅, дальше только reparse/судья), либо assert требует done-узлы при `judging|selected`. Класс дефекта — `code`: карточка формулирует judging-семантику безусловно, реализация её не обеспечивает для всех пропускаемых assert'ами чекпоинтов.
- Легитимные (crash-reachable) переходы F1 не затрагивает — все 16 тестов и probe B/C зелёные.

### Регрессии / деградация / контракты (G)
- Полный `stack.test.ts` — 157/157; совместный B+A тест зелёный. Новых регрессий в угле не выявлено.

### Качество (H)
- Вне F1: reparse-ветка корректно предшествует бюджетным гейтам; invalid-text конверсия не требует сессии; `priorCost`/`attempt` у судьи и кандидатов сохраняются (тесты). Live/paid сессии не запускались (Q6 — только fake executor).

## Что не удалось проверить
- `judging + 0 валидных + failed-done` — только чтением того же волнового блока (probe A покрыл pending-вариант того же корня).
- Assert/scoping детали как таковые — вне угла (другой верификатор), кроме F1.
- Live-выполнение — non-goal (Q6).
