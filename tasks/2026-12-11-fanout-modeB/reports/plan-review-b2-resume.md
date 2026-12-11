VERDICT: fail
Итог: C/M — 0 Critical, 1 Major (остаток Major №4 прошлого ревью: порядок бюджетных гейтов + sticky), 3 Minor (только угол C4/resume/mixed-mode; прочие углы не вердиктились)

# Повторное ревью PLAN.md, угол B2-resume (fan-out B, карточка C4 + переходы манифеста)

Источники: SPEC.md (Q5/Q7, §4.6, §7, §8.4), новый PLAN.md (§1.1, C3 п.2/п.4, C4),
прошлый отчёт `.context/plan-review-b-resume.md`, выборочно код A в
`src/v2/stack.ts` / `registry.ts` / `pipeline.ts`. Утверждения planner проверялись
как недоказанные: каждое закрытие ниже — со ссылкой план:строка и, где уместно, кодом.

## Судьба прошлых находок

### 1. [Critical] Judging-чекпоинт самоинвалидируется — ЗАКРЫТА

- До: assert требовал `judge` в `judging`, писатель создавал его только при успехе.
- Теперь: поле `judge {stepId, model, attempt, sessionID, cost, costKnown}` пишется
  **тем же persist**, что и вход в `judging` (частичная запись `sessionID=""`,
  `cost=0`, `costKnown=false`, `attempt=1`) — PLAN:50-56, таблица коммита PLAN:519.
  Assert зеркалит ровно это: `judge` есть ровно при `judging|selected`, отсутствует
  при `planned|running`; `sessionID==="" ⇒ cost===0 && costKnown===false` —
  PLAN:655-658; ровно один судейский слот при `judging|selected` и ни одного иначе —
  PLAN:670-673. Обновление `judge` при завершении попытки — PLAN:520; сброс при
  повторе — PLAN:530-532.
- Краш-прогон: persist атомарен (tmp+rename), поэтому окно «judging без judge»
  недостижимо; состояния «судья в полёте» (judging+partial+in-flight слот) и
  «судья succeeded, scores нет» (judging+полный judge, scores отсутствуют ровно
  до `selected` — PLAN:659) оба проходят следующий assert. Допущение, на котором
  держится sentinel: succeeded-результат executor несёт непустой `sessionID`
  (failedExecution в A даёт `""`+`costKnown:false`, stack.ts:1259-1275, — корреляция
  не ломается).

### 2. [Major] Семантика повтора failed-кандидатов — ЗАКРЫТА

- Одна семантика зафиксирована в §1.1 и везде повторяётся тождественно:
  pending/in-flight/missing — всегда; failed/interrupted — только при 0 валидных;
  succeeded (валидные и невалидные) — никогда; из `judging` кандидаты не запускаются
  вообще — PLAN:73-78 (таблица), PLAN:82-90 (текст), PLAN:466-467 (C3 волна),
  PLAN:708-714 (C4 resume), инвариант 9 PLAN:125, §1.6 PLAN:209-212, покрытие
  PLAN:1023,1026,1032-1037. Тесты: PLAN:732-738 (терминальная волна ≥1 валидный →
  0 планеров; pending добирается, failed при валидном не трогается), PLAN:764-766
  (0 валидных → только упавшие).
- Grep-проверка старой семантики: `status!=="succeeded"` в плане отсутствует;
  единственное «повторять все не-succeeded» — PLAN:89-90, где оно названо
  отвергнутой альтернативой. Противоречия таблица↔буллет↔тест больше нет.
- Принятая тонкость (не противоречие SPEC): «валидных 0» определяется снимком на
  входе в волну (PLAN:466-467) — при 0 succeeded-валидных на resume failed-слоты
  запускаются параллельно с pending, даже если pending позже даст валидного.
  SPEC:361-363/544-545 эту трактовку не запрещает.

### 3. [Major] Механика повтора судьи — ЗАКРЫТА (для судьи; остаток по кандидатам — Minor N1)

- Replace по индексу, иначе push, дублей stepId нет — PLAN:519; resume
  failed/in-flight → только судья, `attempt+1`, replace, `-attempt-N`, priorCost
  сохраняется — PLAN:524, PLAN:526-532 (формулы по образцу A-узлов stack.ts:1900-1903:
  `attempt=(judge.attempt??1)+1`, `priorCost=slot.cost+slot.priorCost`,
  `priorCostKnown=isStepCostKnown(slot)`), PLAN:713-714. Тесты: PLAN:739-741
  (failed-судья → attempt=2, один слот, артефакт, priorCost), PLAN:745-747
  (невалидный текст → failed, след. resume attempt=2).

### 4. [Major] «Succeeded без scores» → платный перезапуск — ЧАСТИЧНО: reparse есть, гейты его перекрывают (см. Новый Major)

- Закрыто: модель слота-first едина (PLAN:515-524): вход в judging → результат в
  слот → scores/selected отдельным persist; resume при succeeded-слоте без scores →
  reparse `slot.text`, валиден → `selected` без сессии, невалиден → слот failed +
  `failed` без сессии (PLAN:77,524,711-713; тесты PLAN:742-747). SPEC:364-366/540-541
  по смыслу выполнены.
- Не закрыто: порядок p.4 — бюджетные гейты судьи описаны **до** таблицы с reparse
  и без исключения для бесплатной ветки — PLAN:508-513 против PLAN:524. Детали и
  второй гейт в волне — в находке [Major] ниже. Поэтому находка №4 не может быть
  помечена закрытой полностью.

### 5. [Major] Момент поднятия generation — ЗАКРЫТА

- Counter поднимается в том же коммите, что создание манифеста
  (`generation=(counter??0)+1`, затем `counter=generation`), инвариант
  «манифест есть ⇒ gen==counter» — PLAN:58-66, писатель PLAN:455,462-463,
  assert PLAN:667-669, тест PLAN:772-775. Сверено с кодом A: создание
  stack.ts:1612, запись counter stack.ts:1641, рантайм-сверка stack.ts:1567-1572 —
  план повторяет образец верно, только orphan-проверка мерит не по counter, а по
  закрытой сводке (`gen ≤ lastPlanFanout.generation`, PLAN:62-66,674-678), что и
  чинит сценарий «потерянный манифест активной волны проходит как evidence».
  Клауза `summary.generation===counter` при живом манифесте (PLAN:669) легитимно
  недостижима (одна волна на run, cleanup атомарен PLAN:539-547) — на битом
  чекпоинте fail-closed, не дефект.

### Minor №6 (scoping A) — ЗАКРЫТА

- Формулировка теперь «префикс своей фазы/карты **и сохранённый generation-тег
  текущего манифеста**» (PLAN:166 P8, PLAN:687-693), orphan-regex с префиксом.
  Сверено с кодом A: unexpected по тегу `-g<gen>-node-` (stack.ts:474-478) без
  префикса действительно матчил бы `plan-g1-node-0`; реальные формы слотов A —
  stack.ts:1623. Тест сосуществования PLAN:767-769. Остаток унаследованной дыры A
  (чужое поколение рядом с активным манифестом не ловится) — Minor N3.

### Minor №7 (pending-маркер/attempt) — ЗАКРЫТА

- Константы B-маркеров и firstRun по маркеру B **или** `node.state==="pending"`
  (PLAN:171 P13, PLAN:358-361,481), фабрика pending-слота attempt=1/sessionID=""
  (PLAN:460-462). Дополнительно проверено по коду: deriveAgentUsage пропускает
  слоты с `sessionID===""` до проверки строки ошибки (stack.ts:304), поэтому
  pending/in-flight B не двоятся в derived usage даже при чужой строке.

### Minor №8 (опущенные механики A) — ЗАКРЫТА, кроме sticky (см. Новый Major)

- `planned→running` persist до первого in-flight — PLAN:464-465 (образец
  stack.ts:1891-1895); `recordAgentUsage` кандидатов и судьи — PLAN:488-490,520 +
  тест PLAN:609-611; abort после волны — PLAN:495, aborted судьи → failed —
  PLAN:520. Снятие provisional sticky упомянуто только общей строкой C4
  (PLAN:721-723) и отсутствует в коммит-последовательностях C3 — вынесено в Major.

### Minor №9 (assert-полнота) — ЗАКРЫТА по существу, остаток — Minor N2

- scores ⊆ done+valid, winner∈valid и пересчитывается, tieBreak совпадает
  (PLAN:660-662); слот победителя парсится (PLAN:663-664); манифест только на фазе
  `planning` (PLAN:681-684); тесты PLAN:752-757. Кто пишет каждое asserted-поле —
  прослежено: nodes/status/hashBefore (PLAN:455-463), inflight/done+valid
  (PLAN:475-489), running (PLAN:464), judging+judge (PLAN:519), scores/winner/
  tieBreak/selectedAt (PLAN:521), cleanup+summary (PLAN:539-544). Дыры писателя нет.

## Новые находки

### [Major] Бюджетные гейты не привязаны к запуску сессии: бесплатные resume-пути (reparse / пустой runnable) блокируются, а sticky-costKnown не снимается в коммитах

- Локализация 1 (судья): PLAN:508-513 (maxSteps-остаток ≥1 иначе `invalid_input`;
  `agentBudgetError(reviewer)`; `!isRunCostKnown` / `priorCostKnown===false` под
  `--max-cost`; `totalCost>=maxCost`) стоят **перед** таблицей судейского коммита
  PLAN:515-524, внутри которой живёт бесплатный reparse. Исключение для reparse
  не написано (в отличие от `selected`: PLAN:504 явно пропускает сессию и гейты).
- Сценарий (легитимен, без порчи чекпоинта): судья оплачен и закоммичен в слот
  (PLAN:520), краш до scores-persist (PLAN:521). На resume суммарная стоимость уже
  включает судью: при мягком cap волны (SPEC §4.4 перерасход ≤ волны допустим)
  `totalCost>=maxCost` истинно, либо maxSteps исчерпан ровно на n+1, либо
  reviewer-`agentBudgetError` срабатывает на равенстве
  (`usage.sessions >= budget.maxSteps`, registry.ts:363). Resume падает
  `failed`/`invalid_input` до reparse, scores из оплаченного `slot.text` недостижимы,
  каждый следующий resume — то же. Это ровно SPEC:364-366/540-541 («судья отработал →
  баллы из checkpoint, новая сессия не запускается») в бюджетно-плотном конфиге.
- Локализация 2 (волна): PLAN:467-474 описывает гейты волны безусловно («перед
  волной»), без `runnable.length>0`. В образце A гейты обёрнуты в
  `if (runnable.length > 0)` (stack.ts:1857-1889) — именно поэтому resume
  терминальной волны и `selected` там свободны от гейтов. У B при пустом runnable
  (терминал ≥1 валидный → судья; `selected` → запись) безусловный
  `agentBudgetError(planner)` на равенстве лимита падает до судьи/записи, хотя
  планеров запускать не нужно.
- Локализация 3 (sticky): `pipeline.ts:114,196-199` — после любого
  in-flight persist `state.costKnown=false` липкий: `isRunCostKnown` навсегда
  false, пока кто-то не сделает `state.costKnown=undefined` (A: per-node при
  `steps.every(isStepCostKnown)`, stack.ts:1981). В коммитах B снятие sticky
  отсутствует: кандидаты PLAN:488-494, завершение судьи PLAN:520. Общая строка
  PLAN:721-723 («после известной волны снимать… как в A») не фиксирует точки:
  после волны — до гейта судьи (PLAN:512), и после завершения судьи — иначе липкий
  false от judge in-flight persist (PLAN:519) утаскивает гейты `plan_review`.
  Happy-path под `--max-cost` с известными ценами в тестах C3 не покрыт
  (PLAN:599-608 — только отказы), поэтому баг уходит в эксплуатацию зелёным.
- Фикс в плане (одна правка): гейты волны — только при `runnable.length>0`;
  гейты судьи — только когда реально запускается сессия судьи (reparse-ветка и
  конверсия succeeded→failed обходят их, SPEC-hash проверка остаётся);
  снятие sticky — в каждом терминальном коммите при `every(isStepCostKnown)`
  (образец stack.ts:1981), минимум: после волны и при завершении судьи; тесты:
  reparse-resume при исчерпанных maxSteps/maxCost, happy-path `--max-cost`
  волна→судья→запись→первый шаг plan_review.

### [Minor] N1: replace-by-index и поля первого судейского слота для кандидатов/судьи неявны

- Для судьи replace/prior/attempt зафиксированы (PLAN:519,524,526-532). Для
  кандидатов волна говорит «создаёт in-flight слот» (PLAN:475-478) и формулу
  attempt (PLAN:480), но replace по индексу при повторе не назван (образец
  stack.ts:1924-1925,1978 привязан ссылкой «по образцу runFanoutPhase»
  PLAN:452 — исполнитель, скопировавший образец, сделает верно; assert дублей
  PLAN:673 такой push превратит в кирпич следующего resume). Первый судейский
  слот: `attempt` в PLAN:519 не назван значением (только `judge.attempt=1` в
  PLAN:53), поля sessionID/agent/role слота не перечислены. Одна фраза в C3
  («слот кандидата — replace по индексу как в A; судейский слот attempt=1») снимает.

### [Minor] N2: assert-подпись против буллетов; нет status↔node-state согласованности

- `assertPlanFanoutManifest(manifest)` (PLAN:650) не может выполнить буллеты
  «слот победителя парсится» и «hash равен state.stack.plan.hash» (PLAN:663-665) —
  нужны steps/state; какой именно assert это делает, не назначено (кто-то должен
  получить steps — логично `assertPlanFanoutNodeSlots`, PLAN:670). Также assert
  разрешает `judging|selected` с pending/inflight узлом (PLAN:653-654 не связывает
  status и node.state): легитимно недостижимо (judging только после терминальной
  волны, PLAN:73), на ручном/битом чекпоинте волна из judging запустила бы
  кандидатов вопреки PLAN:87-88. Только порченые чекпоинты; одна строка-назначение
  и одна согласованность закрывают.

### [Minor] N3: чужое поколение B рядом с активным манифестом не ловится (унаследовано от A)

- `assertPlanFanoutNodeSlots` запрещает лишние слоты только своего поколения
  (PLAN:670-673, как A stack.ts:474-478); orphan-проверка работает только без
  манифеста (PLAN:674-678). Та же дыра была отмечена в прошлом отчёте мимоходом —
  не регрессия B, только для порченых чекпоинтов. Фикс не требуется для кода;
  стоит одной фразой в плане, чтобы не чинили «вдруг».

## Краш-точки по статусам (свежая проверка)

Общее: persist атомарен; окно потери — между соседними persist. Писатели:
`judge` — вход в judging (partial) / завершение попытки / сброс при повторе;
`scores/winner/tieBreak` — только persist PLAN:521 (или reparse-путь PLAN:524).
Budget-гейты в опасных окнах — см. [Major] выше.

| Точка краша | На диске при resume | Assert следующего resume | Поведение resume | Оценка |
|---|---|---|---|---|
| До persist `planned` | нет манифеста/слотов (preflight до persist, PLAN:459-463) | orphan: слотов нет | создание волны заново, 0 оплачено | ок |
| После `planned`, до `running` | pending-слоты, status planned | judge/scores отсутствуют — разрешено (PLAN:655-659) | running-persist (PLAN:464), волна attempt=1 | ок |
| Во время сессии кандидата | in-flight слот attempt k, узел inflight | node.state inflight разрешён | retry attempt+1, prior сохраняется (PLAN:480,708-710) | ок |
| После терминальной волны, до judging | running, все слоты terminal, ≥1 валидный | ок | runnable пуст (failed не повторяются) → judging; гейты волны — см. Major (2) | ок по семантике |
| 0 валидных, фаза failed | running, слоты failed/succeeded-invalid | ок | повторяются только failed; succeeded-invalid никогда; если нечего повторять — failed без сессий каждый resume (выход — новый run) | ок, ловушка задокументирована PLAN:717-718 |
| Во время сессии судьи | judging + partial judge + in-flight слот | judge ровно partial — ок (PLAN:655-658,670-673) | только судья attempt+1 replace (PLAN:524,526-532) | ок |
| Судья succeeded, scores нет | judging + полный judge + succeeded слот | ок (scores ровно при selected) | reparse без сессии (PLAN:524) — при условии Major-фикса гейтов | ок/Major |
| Судья failed / JSON невалиден | judging, слот failed (текст сохранён), judge полон | ок | только судья attempt+1; кандидаты не запускаются | ок |
| После `selected` persist | scores/winner/tieBreak + статус selected | winner пересчитывается, слот парсится (PLAN:660-664) | 0 сессий, запись плана; гейты волны при пустом runnable — см. Major (2) | ок/err Major |
| После `writePlanFiles`, до cleanup | PLAN.md победителя на диске; чекпоинт selected | ок | идемпотентная перезапись + cleanup одним persist (PLAN:539-547) | ок |
| SPEC-hash/`assertMechanicalAgents` при записи | selected, run failed, план не записан | ок | resume после починки — снова запись без сессий | ок |
| После cleanup | plan_review, манифеста нет, summary+counter, слоты gen≤summary.gen | orphan пропускает как evidence (PLAN:674-678); A-scoping не считает plan-g* своими | обычный plan_review | ок |

## Mixed-mode и generation: что сходится

- Приоритет «манифест важнее singlePath» (PLAN:37-45,439-441), смена n/select при
  активном манифесте → `invalid_input` (PLAN:695-696), манифест+rework-флаги →
  `invalid_checkpoint` (PLAN:697-698), legacy-слот `plan`+n>1 → `invalid_input`
  (PLAN:699-701), Q7-переделка без манифеста → одиночный путь (PLAN:702-703) —
  всё на месте и согласовано с §1.1. Дырок, где resume переделки запускает волну, нет.
- Scoping A и generation-инвариант сверены с кодом выборочно и сходятся (см. №5, №6).

## Что исправить до кода (минимум)

1. [Major] Одно предложение в C3/C4: бюджетные гейты волны только при
   `runnable.length>0`, гейты судьи только при реально запускаемой сессии
   (reparse и конверсия invalid-text — до гейтов), снятие sticky в терминальных
   коммитах (после волны И при завершении судьи); плюс тесты reparse при
   исчерпанных лимитах и happy-path под `--max-cost`.
2. Остальное (Minor N1–N3) — уточнения формулировок тем же проходом; код не
   блокируют при аккуратной реализации по образцу A.

Прошлые Critical №1 и Major №2/№3/№5 закрыты полностью; Major №4 закрыт по
модели коммита, но его бюджетный хвост оставлен новым [Major] выше.
