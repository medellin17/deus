# VERDICT: fail

**Defect class: code** (doc-drift в `src/v2/README.md:278`)

## Таблица проверок (запущено лично)

| Команда | Exit | Результат |
|---|---|---|
| `grep -n "C17" SYSTEM_INVARIANTS.md` | 0 | `504:## Orchestration C17 — stack fan-out mode A` ✓ |
| `grep -n "Fan-out" src/v2/README.md` | 0 | `222:## Fan-out режим A` (+`:364`) ✓ |
| `npm test` | 0 | `tests 1273`, `pass 1273`, `fail 0`, `skipped 0`, duration 40.2 s ✓ |
| `npm run typecheck` | 0 | `tsc --noEmit` без вывода ✓ |

Дополнительно: `git diff --numstat` → `SYSTEM_INVARIANTS.md 36/0`, `src/v2/README.md 176/0` (только вставки, удалений нет), `AGENTS.md`/`INDEX.md` не в диффе; `wc -l src/v2/fanout.ts` = 803; mtime кода 19:09–19:10, доков — 19:50–19:51 (код при C10 не менялся).

## Проверка C17 (формат и тесты)

- 8 правил, у каждого `Rule → Why → Check` — формат выдержан.
- **70** кавычечных имён тестов из блока `Check` — все 70 существуют как объявления `it(...)`/`test(...)` в `config.test.ts`/`fanout.test.ts`/`stack.test.ts` (проверено скриптом: missing = 0). Полный прогон 1273/1273 без skip ⇒ все зелёные.
- Сюиты `planFanout`, `renderFanoutRunSummary` существуют; `roles.test.ts:101` read-only overlay есть; outside-focus assertion есть (`stack.test.ts:2755,3845,4441`).
- Покрытие требуемых пунктов: read-only N (rule 2), code fan-in (rule 4), coverage/precedence (rule 4), hash/fingerprint (rule 2), single writer + cost (rule 3), resume (rules 3/5/6), C12 (rule 5), n=1 (rule 8) — полное.

## Карта «утверждение ↔ код ↔ тест» (подтверждено)

| Утверждение | Код | Статус |
|---|---|---|
| `n` 1..5, default 1 | `config.ts:235-241` | ✓ |
| verify.partition только `angle`; review `area|angle` | `config.ts:251-269` | ✓ |
| seed null/≥0, default 0, не в `ExecutorInput` | `config.ts:243-249`; grep seed в `types.ts`/`executor.ts` пуст | ✓ |
| angles 1..8, unique/non-empty, verify default 4 | `config.ts:203,209-233,277-280` | ✓ |
| `n <= angles.length` в loadConfig; area — после planning | `config.ts:310-320`; `stack.ts:1600` | ✓ |
| неизвестные ключи, `fanout.plan/implement` → ошибка | `config.ts:294-298,332-336` | ✓ |
| смена конфига на resume → `invalid_input` | `stack.ts:1573-1584` | ✓ |
| раскладка: `seed % len`, floor-куски, покрытие ровно один раз | `fanout.ts:342-351` | ✓ |
| одна волна, read-only (`stackPermissions`, `READ_ONLY_RULES`: edit/shell/subagent deny) | `stack.ts:1549-1554,1897-1996`; `pipelines.ts:3-7` | ✓ |
| preflight N моделей, мягкий cap ≤ N | `stack.ts:1633-1637,1857-1889` | ✓ |
| pending known-zero / in-flight unknown / sticky снимается при `every(isStepCostKnown)` | `stack.ts:1427-1445,1906-1928,1981` | ✓ |
| crash под cap → отказ; без cap `priorCostKnown=false` | `stack.ts:1873-1877,1902-1903`; `pricing.ts:168` | ✓ |
| hash SPEC/PLAN + fingerprint до/после, mismatch/unavailable → failed | `stack.ts:1649-1664,2059-2075`; `stack-card.ts:18-23,40` | ✓ |
| fan-in: таблица исходов, precedence, `blocked+plan→code`, canonical JSON + `aggregateHash`, `parseVerdict` | `fanout.ts:425-434,520-589,611-632,782-802` | ✓ |
| routing §4.8, blocked терминален (R9/OQ3, resume без сессий) | `stack.ts:1666-1827,1831-1849` | ✓ |
| generation в step id | `stack.ts:1623` | ✓ |
| `lastFanout` + legacy-id aggregate (`attempt=generation`, cost 0) | `fanout.ts:742-779`; `stack.ts:2131-2153`; `acceptedCardsEvidence` (`stack.ts:1204-1213`) | ✓ |
| артефакты `fanout-plan_review|verifying-<card>.json|.md`, legacy имена, run.md схема, blocked «—» | `stack.ts:2221-2287`; `fanout.ts:693-779`; `pipeline.ts:447` | ✓ |
| progress-строки, exit codes (blocked 2, failed 1) | `fanout.ts:668-682`; `cli.ts:976-980` | ✓ |
| P10 только при effective n>1; P11 после сводки | `stack.ts:1586-1596`; `stack.ts:2659-2671,3139-3151` | ✓ |
| n=1 без манифеста/слотов/сессий | `stack.ts:2665-2683` и fan-out путь только при `n>1 || manifest` | ✓ |
| P7 render-only | `pipeline.ts` +4 строки (import + render) | ✓ |

## Найденный дефект (единственный)

`src/v2/README.md:278` утверждает: «`budget.maxSteps` (`sessions + N <= maxSteps`)».
Фактический код (`src/v2/stack.ts:1860`): `usage.sessions + runnable.length > budget.maxSteps`, где на resume `runnable` — только незавершённые узлы.

Тест `stack.test.ts:3148` «counts only remaining nodes on a partial resume (maxSteps = n)»: `sessions=2`, `maxSteps=3`, `remaining=1` → проходит (2+1 ≤ 3), тогда как по README (2+3 > 3) должен быть отказ. C17 (rule 3, Check) при этом формулирует верно — «counts only remaining nodes on a partial resume». То есть два документа C10 противоречат друг другу, а README — коду. Локализация точная, severity — minor (README строже кода, ложного разрешения не даёт).

Рекомендация: в README заменить `sessions + N` на `sessions + remaining` (или добавить оговорку «на resume — только failed/interrupted узлы»).

## Регрессии

- `AGENTS.md`/`INDEX.md` не менялись ✓; диффы доков — только вставки (36/0, 176/0) ✓; существующие доки не удалены ✓.
- Код не менялся в рамках C10: mtime `fanout.ts`/`stack.ts`/`config.ts`/`cli.ts`/`pipeline.ts` = 19:09–19:10 против 19:50–19:51 у README/SYSTEM_INVARIANTS/PLAN ✓; `fanout.ts` = 803 строки ✓.
- `npm test` 1273/1273, typecheck 0 ✓; README на русском ✓.
- Заявленный «git scope только README/SYSTEM_INVARIANTS/PLAN» неточен как описание всего worktree: в дереве также незакоммиченные C1–C9 (`config.ts`, `stack.ts`, `cli.ts`, `pipeline.ts`, тесты, новые `fanout.ts`/`fanout.test.ts`). Это ожидаемый хвост предыдущих карточек, но фактически изменённых файлов больше трёх.

## Что не удалось проверить

- Пошаговый прогон каждого из 70 тестов отдельно (`--test-name-pattern`) — не запускался; зелёность выведена из полного прогона (fail 0, skipped 0).
- Live/paid прогоны — запрещены условиями.
- PLAN.md untracked ⇒ диффом его изменение не подтверждено, только mtime и текст `Status: done` (строка 949).

## Сводка по карточкам

**Все карточки C1–C10 верифицированы, но переходить к финальному отчёту S11 нельзя без правки одной строки README** (C10 = fail, doc-drift `README.md:278`); после исправления формулы `maxSteps` достаточно повторить `npm test`/`typecheck` и перепроверить grep — карточка закрывается.

Durable-копию (`.context/code-verification-report-c10-docs-fanout.md`) записать не успел: лимит шагов исчерпан до вызова `write`.

---

## Повторная верификация C10 (rework=1, 2026-12-10)

# VERDICT: pass

**Defect class: none** — doc-drift `README.md:278` снят; регрессий нет.

## Таблица проверок (запущено лично)

| Команда | Exit | Результат |
|---|---|---|
| `grep -n "C17" SYSTEM_INVARIANTS.md` | 0 | `504:## Orchestration C17 — stack fan-out mode A` (без изменений) |
| `grep -n "Fan-out" src/v2/README.md` | 0 | `222:## Fan-out режим A`, `366:- \`run.md\`: блок \`## Fan-out\`…` (366 вместо 364 — сдвиг на +2 строки правки) |
| `npm test` | 0 | `tests 1273`, `suites 171`, `pass 1273`, `fail 0`, `skipped 0`, duration 48.2 s |
| `npm run typecheck` | 0 | `tsc --noEmit`, вывода нет |

## Evidence снятия дефекта (до → после)

**До (прошлый отчёт, README:278):**
> 3. До волны проверяются бюджеты: `budget.maxSteps` (`sessions + N <= maxSteps`).

**После (README:278–283, прочитано лично):**
> 3. До волны проверяются бюджеты: `budget.maxSteps`
>    (`usage.sessions + runnable.length <= maxSteps`, где `runnable` — только
>    незавершённые узлы: pending/in-flight/failed/interrupted; на resume успешные
>    узлы не считаются), per-agent `agentBudgetError` (остаток `maxCost` должен
>    быть `> 0`, неизвестный расход — fail-closed) и run cap
>    (`isRunCostKnown(state)` и `totalCost(state) < maxCost`).

**Код (`src/v2/stack.ts:1852-1864`, прочитано лично):**
```ts
const runnable = manifest.nodes.filter((node) => {
  const slot = slotOf(node.stepId);
  return slot === undefined || slot.status !== "succeeded";
});
...
if (budget?.maxSteps !== undefined && usage.sessions + runnable.length > budget.maxSteps) {
```

**Тест (`src/__tests__/v2/stack.test.ts:3148`):**
> `it("counts only remaining nodes on a partial resume (maxSteps = n)")` — `sessions=2`, `maxSteps=3`, после resume запускается ровно `["plan-review-g1-node-2"]`; по старой формуле `2 + 3 > 3` был бы отказ, тест зелёный в прогоне 1273/1273.

**Согласованность с C17 (rule 3, `SYSTEM_INVARIANTS.md:516-518`):** формула не переопределяется, Check содержит тот же тест «counts only remaining nodes on a partial resume (maxSteps = n)». Расхождения README ↔ C17 больше нет.

**Grep старой формулы:** `grep -n "sessions + N" src/v2/README.md` → exit 1 (вхождений нет). Единственное упоминание `sessions +` — новая формула `usage.sessions + runnable.length` (`:279`). Оговорка про незавершённые узлы и resume присутствует.

## Scope rework'а

- После прошлой верификации (файл отчёта 19:59) изменены только `src/v2/README.md` (mtime 20:07) и `PLAN.md` (20:08). `SYSTEM_INVARIANTS.md` — 19:51, код `fanout.ts`/`stack.ts` — 19:09, тесты — 19:40: код и инварианты не трогались.
- `git diff --numstat`: `SYSTEM_INVARIANTS.md 36/0`, `src/v2/README.md 178/0` — только вставки, ни одна существующая строка не изменена/удалена (178 против 176 в прошлом отчёте = +2 строки правки той же вставки). README — один хунк `@@ -221,0 +222,178 @@`, правка локализована внутри нового раздела.
- `wc -l src/v2/fanout.ts` = 803 (совпадает с прошлой проверкой); `AGENTS.md`/`INDEX.md` отсутствуют в `git status`.
- `PLAN.md:949`: `**Status:** done (2026-12-10, rework=1) — … формула budget.maxSteps приведена к коду (sessions + runnable.length); grep C17/Fan-out, npm test 1273/1273, npm run typecheck 0.` Отметка совпадает с фактическим состоянием.
- Отчёты c7/c8/c9 (mtime 19:05–19:44) не перезаписаны; канонический файл дополнен этой секцией, прошлый fail сохранён выше.

## Регрессии

- **[Critical/Major/Minor]: не выявлено.**
- Тесты: 1273/1273, fail 0, skipped 0 — прежние сюиты не сломаны.
- Typecheck: 0 ошибок.
- Контракты/код не менялись (mtime до правки README), поэтому регрессионное влияние нулевое по построению: rework — только текст README + отметка PLAN.
- `grep "Fan-out"` даёт `:222` и `:366` (прежний `:364` сдвинут правкой на +2 строки — ожидаемо, не потеря ссылки).
- Перечень состояний в README (`pending/in-flight/failed/interrupted`) — ровно дополнение к фильтру `status !== "succeeded"`; внутренние sentinel-состояния (pending/in-flight) и interrupted-результат попадают под этот фильтр.

## Что не удалось проверить

- Побайтовое сравнение README с состоянием на момент прошлого отчёта: README не закоммичен, снимка нет. Снятие дефекта доказано текущим текстом + отсутствием старой формулы + совпадением с кодом/тестом; неизменность остального раздела — mtime, характером диффа (только вставки, один хунк) и `+2` строки.
- Live/paid прогоны — запрещены условиями карточки.

## Итог

C10 закрыта: все карточки C1–C10 верифицированы. **Переход к S11 (финальный отчёт) возможен.**
