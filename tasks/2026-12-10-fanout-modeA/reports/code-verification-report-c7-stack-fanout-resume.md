# Code verification — C7 stack-fanout-resume

Дата: 2026-12-10. Объект: `PLAN.md` C7, `SPEC.md` §2 S4, §4.3, §4.6, §4.10, §4.12, §8.3.
Режим: verify-only; код/PLAN/SPEC не менялись.

## VERDICT: fail

Defect class: code

Причина (единственная): отсутствует обязательный тест из C7 «Как» п.4 и §8.3 — **abort во время fan-out-волны → `interrupted`; resume повторяет interrupted-узел, не succeeded**. Ветка реализована (`stack.ts:1969-1972` ставит `status:"failed"`/`"run interrupted"`, `:1996-1998` → `finish("interrupted")`, runnable-фильтр `:1852-1855` повторяет не-succeeded), но **ни один тест её не исполняет**. `grep -niE "abort|interrupt|signal"` по `stack.test.ts` даёт только n=1-тесты (532, 969) и не-fanout `AbortController`; в `fanout`-диапазоне (2595–4111) совпадений нет. Ближайший аналог C6-дефекта (отсутствующий тест) → `Defect class: code`. Severity: [Minor]; поведенческого бага не найдено, требуется тест.

Остальные acceptance-пункты подтверждены.

## Команды (прогнаны лично)

| # | Команда | Exit | Ключевое число |
|---|---|---|---|
| 1 | `node --import tsx --test src/__tests__/v2/fanout.test.ts` | 0 | tests 38, pass 38, fail 0, suites 3 |
| 2 | `node --import tsx --test --test-name-pattern "fanout" src/__tests__/v2/stack.test.ts` | 0 | tests 42, pass 42, fail 0, suites 2 |
| 3 | `node --import tsx --test src/__tests__/v2/stack.test.ts` | 0 | tests 116, pass 116, fail 0, suites 13 |
| 4 | `npm run typecheck` (`tsc --noEmit`) | 0 | вывод пуст (0 ошибок) |
| 5 | `npm test` (`node --import tsx --test "src/__tests__/**/*.test.ts"`) | 0 | tests 1258, pass 1258, fail 0, suites 168 |

Все заявленные числа совпали: 38 / 42 / 116 / 0 / 1258.

## Карта DoD/SPEC ↔ evidence

| Пункт | Код | Тест |
|---|---|---|
| resume той же фазы → сохранённые назначения, раскладка не пересчитывается | `stack.ts:1556-1584` (manifest pool/nodes), без `planFanout` на resume | 3117: resume зовёт только `plan-review-g1-node-2` |
| hash/fingerprint ≠ `hashBefore` → `failed` до сессии | `stack.ts:1649-1664` | 3370 (SPEC изменён → failed, 0 сессий), 2916 (read-only broke) |
| смена `n/partition/seed/angles/generation` → `invalid_input` до сессий | `:1567-1584` | 3098 (seed), 3453 (n→1); `angles` через pool-сравнение |
| `fanoutGeneration === manifest.generation`, иначе `invalid_input` | `:1567-1572` | код-инспекция; отдельного теста на несовпадение (целое ≠) нет — не выделено карточкой |
| orphan-поколение без манифеста → `invalid_checkpoint` | `:488-503` (`assertNoOrphanFanoutSlots`, `gen > max(lastFanout)`/0) | 3235 (`-g9-` без манифеста) |
| точный набор node-слотов (R4) | `:467-480` (`assertFanoutNodeSlots`, без skip при `steps.length===0`) | 3392 (missing/extra slot) — наблюдение C5 #4 закрыто |
| succeeded не повторяется; failed повторяется `attempt+1` | `:1852-1855`, `:1897-1903` | 3117 (attempt 2, `priorCost=0.001`, `priorCostKnown=true`, node1 attempt 1) |
| in-flight crash: под cap — fail-closed 0 сессий; без cap — retry `priorCostKnown=false`, sticky | `:1872-1888`, `:1903`, `:1980`, `:2000-2011` | 3149 (`isRunCostKnown===false`, `costKnown===false`, 0 сессий под cap, retry при `priorCost=0`) |
| pending known-zero → resume под cap возможен; pending не считается сессией (M3) | `:1640`, `:1900`, `:3332`-тест | 3332 (нет `agentUsage`, `maxSteps:3`, `maxCost:5` → проходит) |
| known-волна снимает provisional-sticky (P8) | `:1980` `if (every(isStepCostKnown)) state.costKnown=undefined` | 3117 (`state.costKnown===true`, `isRunCostKnown===true`) |
| после волны unknown под cap → phase `failed`; без cap — unknown≠$0 | `:2000-2011` | 3149 / §1.7 |
| abort во время волны → `interrupted`; resume повторяет | `:1969-1972`, `:1996-1998`, `:1852-1855` | **НЕТ ТЕСТА (дефект)** |
| blocked aggregate + blocked-by-routing → resume без сессий (R9) | `:1674-1685` (plan), `:1735-1748` (verify `keepBlocked`), `:1831-1849` | 2783, 2810, 3724, 3804, 3893, 3956 |
| aggregate-слот: `parseVerdict(text)`==`verdict`, SHA-256==`aggregateHash`, сводка условно | `:510-553` (`assertFanoutAggregateSlot`) | 3202 (text≠manifest → `invalid_checkpoint`) |
| **Minor №1**: blocked-by-routing без сводки не даёт `invalid_checkpoint` | `:540-546` (`if summary===undefined return`) | 2783/2810/3724/3893 — resume возвращает blocked, 0 сессий |
| R13: резерв по remaining, не полному N | `:1860` `usage.sessions + runnable.length` | 3043 (2 succeeded + 1 pending при `maxSteps=N`) |
| P10 mixed `n=1→n>1` | `:1589-1596` | 3269, 4020 |
| P11 mixed `n>1→n=1` | `:2660-2668`, `:3137-3146` | 3300, 3477, 3994 |
| `n=1`: без манифеста, старый путь | `:2669`/`:3148` ветвление | 3508, 4096; 116 stack зелёные |
| `coverageGaps` в порядке раскладки (SPEC §4.6) | `fanout.ts:488-512` (срезы узлов по порядку + незанятый пул) | `fanout.test.ts:242` (b,a,c ≠ алфавит) |
| P10/P11 для plan_review (Minor №3) | см. выше | 3269 (P10), 3300/3477 (P11) |
| обновлённый C5-тест не ослаблен | `stack.test.ts:3528-3606`: добавлена `lastFanout[gen1]` (комментарий 3575) | assert `reviewerUsage.sessions===0` сохранён; смысл не ослаблен |

## Изменённые файлы (working tree)

- `src/v2/stack.ts` (+1092/−2) — C5+C6+C7 (весь fanout незакоммичен).
- `src/__tests__/v2/stack.test.ts` (+1521/−1).
- `src/v2/fanout.ts` (untracked, 657 строк; 647→657 = +тест-порядок coverageGaps).
- `src/__tests__/v2/fanout.test.ts` (untracked, 675 строк, 38 тестов).
- `PLAN.md` (untracked, отметка C7).
- `src/v2/config.ts` (+176/0), `src/__tests__/v2/config.test.ts` (+180/−1) — C1, mtime 16:58/16:59, C7 не трогал.
- `pipeline.ts`/`cli.ts`/`package.json` — без изменений (git clean, mtime прежние).
- `SPEC.md` не менялся (mtime 14:46).

## Вердикт по обновлённому C5-тесту

Тест «does not derive phantom reviewer sessions…» (`:3528`) дополнен сводкой `generation:1` (комментарий 3575 «C7 orphan rule») — это требование нового orphan-контракта. Ключевое утверждение `reviewerUsage.sessions === 0` сохранено; добавление сводки его не ослабляет. Принять.

## Что не удалось проверить

- Abort-в-волне: нет теста → не доказано (причина fail). Поведение по коду выглядит корректным — но это `ГИПОТЕЗА`, не evidence.
- CLI exit e2e для blocked — C8/C9 (unit `stackExitCode` вне scope C7).
- Live/paid — запрещено ограничением.
- Environment-блокеров нет, все 5 команд exit 0.

## Можно ли переходить к C8

Нет — сначала добавить один тест abort-во-время-волны (fake executor с `AbortController` в `fanoutOptions`-прогоне; assert: узел `failed`+`error:"run interrupted"`, run `interrupted`, resume зовёт только interrupted-узел), после зелёного прогона — C8.

## Осталось сделать

1. Записать durable-копию в `.context/code-verification-report-c7-stack-fanout-resume.md` (шаги исчерпаны до записи; каноническое имя c6 не перезаписывать).
2. После реворка — перепроверить abort-тест и прогнать те же 5 команд.

---

## Повторная верификация C7 (rework=1, 2026-12-10)

VERDICT: pass
Defect class: none

Объект: `PLAN.md:677` C7 (Status: done), `SPEC.md` §4.10 (переход `running + abort → interrupted`, resume повторяет interrupted), §8.3 («Abort во время волны → `interrupted`; resume повторяет interrupted, не succeeded»), карточка C7 «Как» п.4.
Режим: verify-only; код, `PLAN.md`, `SPEC.md`, конфиги не менялись; commit/push не выполнялись; live/paid не запускались.

### Команды (прогнаны лично, 2026-12-10)

| # | Команда | Exit | Ключевое число / хвост |
|---|---|---|---|
| 1 | `node --import tsx --test src/__tests__/v2/fanout.test.ts` | 0 | tests 38, pass 38, fail 0, suites 3 |
| 2 | `node --import tsx --test --test-name-pattern "fanout" src/__tests__/v2/stack.test.ts` | 0 | tests 43, pass 43, fail 0, suites 2 |
| 3 | `node --import tsx --test src/__tests__/v2/stack.test.ts` | 0 | tests 117, pass 117, fail 0, suites 13 |
| 4 | `npm run typecheck` (`tsc --noEmit`) | 0 | вывод пуст (0 ошибок) |
| 5 | `npm test` (`node --import tsx --test "src/__tests__/**/*.test.ts"`) | 0 | tests 1259, pass 1259, fail 0, suites 168 |

Дополнительно (не входят в 5 обязательных, для точной привязки и регресс-сверки):

| Команда | Exit | Ключевое число |
|---|---|---|
| `node --import tsx --test --test-name-pattern "interrupts the wave on abort" src/__tests__/v2/stack.test.ts` | 0 | tests 1, pass 1 — новый тест исполняется, а не скипается |
| `node --import tsx --test src/__tests__/v2/config.test.ts` | 0 | tests 21, pass 21 |
| `node --import tsx --test src/__tests__/v2/cli-stack.test.ts` | 0 | tests 10, pass 10 |

Все заявленные implementer'ом числа совпали: 38 / 43 / 117 / 0 / 1259.

### Evidence снятия дефекта

Дефект прошлого отчёта: ветка abort-во-время-волны реализована, но не исполнялась ни одним тестом.

1. **Тест существует и исполняет abort in-flight.** `stack.test.ts:3202`:
   `void it("interrupts the wave on abort and resumes only the interrupted node", async () => {`.
   Fake executor: `plan` → карточки; `plan-review-g1-node-1` → `await new Promise((resolve) => setImmediate(resolve)); controller.abort(); return ok(input, review("pass"));` (`:3207-3212`); `options = fanoutOptions(executor, dir, {}, { signal: controller.signal })` (`:3216`). Abort происходит внутри `executor.run` узла 1, т.е. в полёте, а не после волны. Детерминизм: узлы 0/2 завершаются микрозадачами раньше `setImmediate` узла 1.
2. **Ассерты первого прогона** (`:3219-3226`): run `interrupted`; `plan-review-g1-node-1` → `status:"failed"`, `error:"run interrupted"`; узлы 0 и 2 → `succeeded` (закоммичены до abort). Это ровно §4.10/§8.3.
3. **Ассерты resume** (`:3228-3245`): resume без `signal`, `resume: loadRunState(...)`; `nodeCalls` строго `["plan-review-g1-node-1"]` — succeeded-узлы не повторяются; узел `succeeded`, `attempt:2`, `priorCost:0.001`, `priorCostKnown:true`; фаза доходит до `lastFanout[0].aggregate.verdict === "pass"`.
4. **Ветки кода целы** (реализация C7 не менялась, numstat `1092/2` совпадает с прошлым отчётом):
   - `stack.ts:1852-1855` — runnable = только не-succeeded:
     `const runnable = manifest.nodes.filter((node) => { const slot = slotOf(node.stepId); return slot === undefined || slot.status !== "succeeded"; });`
   - `stack.ts:1969-1972` — failed + «run interrupted» после ответа узла:
     `if (options.signal?.aborted) { result.status = "failed"; result.error = "run interrupted"; }`
   - `stack.ts:1996-1998` — `finish("interrupted", "run interrupted")` после `Promise.all(wave)`.
5. **Тест ловит именно эти ветки:** без per-node abort-check узел 1 был бы `succeeded` → падает assert `:3221`; без `finish("interrupted")` узел 1 как failed уходит в `aggregateFanout` → `finish("failed")` (`stack.ts:2045-2047`), run не `interrupted` → падает assert `:3219`. Значит тест не вакуумный.
6. **Остатки мутаций отсутствуют:** `grep -rn "mutation-probe" src/ PLAN.md SPEC.md` → пусто; `grep -rn "false &&"` по `stack.ts`/`fanout.ts`/обоим тестам → единственное совпадение `stack.ts:2776` (`options.baseline !== false && !state.baseline`, легитимный код); в добавленных строках `stack.ts` нет `console.`/`debugger`/`TODO`/`FIXME`; в новых строках теста нет `.only(`/`.skip(`/`console.`.
   Мутационную проверку implementer'а я **не воспроизводил** (verify-only: править код нельзя). Его откат подтверждён косвенно: numstat stack.ts идентичен прошлому отчёту, цитируемые строки совпадают байт-в-байт, grep чист.

### Регрессии

| Проверка | Факт | Ожидание |
|---|---|---|
| fanout.test.ts | 38/38 | 38 без изменений |
| fanout pattern stack | 43/43 | 42 прежних + 1 новый |
| stack.test.ts | 117/117 | 116 + 1 |
| `npm test` | 1259/1259 | 1258 + 1 |
| config.test.ts | 21/21 | без изменений |
| cli-stack.test.ts | 10/10 | без изменений |
| `void it(` в stack.test.ts | 117 | нет скрытых skip/only |
| `fanout.ts` | 657 строк | 657, не менялся |
| `pipeline.ts` / `cli.ts` / `package.json` | git clean, mtime 2026-12-02 / 2026-12-09 / 2026-11-22 | не тронуты |
| `SPEC.md` | mtime 14:46, не менялся | не тронут |

Карта DoD прошлого отчёта остаётся валидной: `stack.ts` побайтово не менялся (numstat `1092/2`), все цитированные строки кода на месте. В `stack.test.ts` новый тест вставлен в `:3202` (+46 строк, удалений не добавилось: `1567/1` против `1521/1`), поэтому ссылки на тесты **до** 3202 не сдвинулись (напр. resume-failed начинается на `:3117`), а тесты **после** — сдвинуты на +46 (напр. aggregate-slot `3202 → 3248`, orphan `3235 → 3281`). Это сдвиг нумерации, не изменение содержания.

### Изменённые файлы после rework

- `src/__tests__/v2/stack.test.ts` — +46 строк (новый abort-тест), единственное содержательное изменение.
- `PLAN.md` — `:677` Status обновлён на фактические числа: «fanout tests 38/38, fanout pattern 43/43, stack tests 117/117, typecheck 0, `npm test` 1259/1259».
- `src/v2/stack.ts` — mtime сдвинут (18:58:52, след apply/revert мутаций), **содержимое не изменилось**: numstat `1092/2` как в прошлом отчёте, цитаты веток совпадают.
- Остальное (`fanout.ts`, `fanout.test.ts`, `config.ts`, `config.test.ts`, `pipeline.ts`, `cli.ts`, `package.json`, `SPEC.md`) — без изменений после прошлого отчёта.

### Наблюдение (не дефект, вне scope rework)

Карточка C7 (`PLAN.md:707-709`) формулирует `priorCostKnown=false` для «failed/interrupted» обобщённо, тогда как SPEC §4.10 требует `false` только для in-flight/unknown prior. Abort-узел здесь вернул known cost ($0.001) до abort-check, поэтому `priorCostKnown:true` соответствует SPEC; тот же принцип уже был принят прошлой верификацией для known-failed retry (`:3117`). Противоречия acceptance нет; при следующей правке PLAN формулировку стоит уточнить.

### Что не удалось проверить

- Live/paid прогон — запрещён ограничением; unit fake-executor покрывает ветку.
- Независимое воспроизведение мутаций — запрещено (verify-only, код не править); заменено анализом «какой ассерт ловит какую мутацию» + grep остатков.
- CLI exit e2e для `interrupted` — C8/C9, вне scope C7.

### Можно ли переходить к C8

Да. Дефект снят: abort-ветка исполняется тестом, 5 обязательных команд зелёные (38 / 43 / 117 / 0 / 1259), регрессий не найдено. Это не второй fail — S9 stop не применяется.
